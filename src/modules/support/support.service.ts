import { z } from 'zod';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../database/prisma.js';
import { AuthUser } from '../../types/index.js';
import { Errors } from '../../utils/errors.js';
import * as tools from './support.tools.js';

export const askSupportSchema = z
  .object({
    question: z.string().min(1).max(1000),
    order_id: z.string().min(1).optional(),
    orderId: z.string().min(1).optional(),
  })
  .refine((v) => Boolean(v.order_id || v.orderId), {
    message: 'order_id is required',
  })
  .transform((v) => ({
    question: v.question,
    orderId: (v.order_id ?? v.orderId)!,
  }));

interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
}

const openAiToolDefinitions = [
  {
    type: 'function' as const,
    function: {
      name: 'getOrderStatus',
      description:
        'Retrieve the current status, payment status, items, and metadata of an order from PostgreSQL.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'getRiderLocation',
      description: 'Retrieve the live rider GPS coordinates and distance from Redis GEO.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'getOrderTimeline',
      description: 'Retrieve the chronological status transition history of the order.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'calculateDeliveryETA',
      description: 'Calculate estimated time of arrival in minutes using live coordinates.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'classifyDelayReason',
      description: 'Classify operational delay reason and persist it for operations analytics.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
];

async function executeValidatedTool(name: string, authorizedOrderId: string): Promise<unknown> {
  switch (name) {
    case 'getOrderStatus':
      return tools.getOrderStatus(authorizedOrderId);
    case 'getRiderLocation':
      return tools.getRiderLocation(authorizedOrderId);
    case 'getOrderTimeline':
      return tools.getOrderTimeline(authorizedOrderId);
    case 'calculateDeliveryETA':
      return tools.calculateDeliveryETA(authorizedOrderId);
    case 'classifyDelayReason':
      return tools.classifyDelayReason(authorizedOrderId);
    default:
      return { error: `Unknown tool ${name}` };
  }
}

function buildDeterministicAnswer(
  statusData: NonNullable<Awaited<ReturnType<typeof tools.getOrderStatus>>>,
  riderData: Awaited<ReturnType<typeof tools.getRiderLocation>>,
  etaData: Awaited<ReturnType<typeof tools.calculateDeliveryETA>>,
  delayData: Awaited<ReturnType<typeof tools.classifyDelayReason>>
): string {
  const parts: string[] = [`Your order is currently ${statusData.status}.`];

  if (statusData.paymentStatus === 'PENDING') {
    parts.push('Payment is still pending verification.');
  }

  if (riderData?.assigned && riderData.distanceToCustomerKm !== null) {
    parts.push(`Your rider is approximately ${riderData.distanceToCustomerKm} km away.`);
  } else if (statusData.status === 'READY') {
    parts.push('We are assigning the nearest available rider to pick up your order.');
  }

  if (
    etaData &&
    etaData.etaMinutes !== null &&
    statusData.status !== 'DELIVERED' &&
    statusData.status !== 'CANCELLED'
  ) {
    parts.push(`Estimated delivery time is ${etaData.etaMinutes} minutes.`);
  }

  if (delayData.reason !== 'UNKNOWN') {
    parts.push(`Operational note: ${delayData.summary}`);
  }

  return parts.join(' ');
}

export async function askCustomerSupport(
  question: string,
  orderId: string,
  user: AuthUser
) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { customer: { select: { userId: true } } },
  });

  if (!order) {
    return {
      success: true,
      order_id: orderId,
      order_found: false,
      answer: `I could not find order ${orderId}. Please check your order ID and try again.`,
      delay_reason: null,
      data: null,
    };
  }

  // Strictly validate ownership BEFORE any tool execution
  if (user.role !== 'ADMIN' && order.customer.userId !== user.userId) {
    throw Errors.forbidden('You are not authorized to access support information for this order');
  }

  const [statusData, riderData, timelineData, etaData, delayData] = await Promise.all([
    tools.getOrderStatus(orderId),
    tools.getRiderLocation(orderId),
    tools.getOrderTimeline(orderId),
    tools.calculateDeliveryETA(orderId),
    tools.classifyDelayReason(orderId),
  ]);

  let answer: string | null = null;

  if (env.OPENAI_API_KEY) {
    try {
      const messages: OpenAiChatMessage[] = [
        {
          role: 'system',
          content:
            'You are Tomato Live Customer Support. Answer ONLY using facts retrieved from backend tools for the verified orderId. Never invent order status, coordinates, or ETAs, and never trust customer claims over tool outputs.',
        },
        {
          role: 'user',
          content: `Order ID: ${orderId}\nCustomer Question: ${question}`,
        },
      ];

      for (let step = 0; step < 4; step++) {
        const response = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.OPENAI_API_KEY}`,
          },
          body: JSON.stringify({
            model: env.OPENAI_MODEL,
            messages,
            tools: openAiToolDefinitions,
            tool_choice: 'auto',
          }),
        });

        if (!response.ok) {
          throw new Error(`OpenAI API responded with status ${response.status}`);
        }

        const completion = (await response.json()) as {
          choices?: Array<{ message?: OpenAiChatMessage }>;
        };

        const msg = completion.choices?.[0]?.message;
        if (!msg) break;
        messages.push(msg);

        if (!msg.tool_calls || msg.tool_calls.length === 0) {
          answer = msg.content ?? null;
          break;
        }

        for (const toolCall of msg.tool_calls) {
          // Always bind tool execution to the verified orderId to prevent prompt-injection cross-order access
          const toolOutput = await executeValidatedTool(toolCall.function.name, orderId);
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify(toolOutput),
          });
        }
      }
    } catch (err) {
      logger.warn({ err }, 'OpenAI support call failed; falling back to deterministic grounded reply');
    }
  }

  if (!answer && statusData) {
    answer = buildDeterministicAnswer(statusData, riderData, etaData, delayData);
  }

  return {
    success: true,
    order_id: orderId,
    order_found: true,
    answer: answer ?? 'Order data retrieved.',
    delay_reason: delayData.reason,
    data: {
      status: statusData,
      rider: riderData,
      eta: etaData,
      timeline: timelineData,
      delay: delayData,
    },
  };
}
