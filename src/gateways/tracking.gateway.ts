import { Response } from 'express';
import { Redis } from 'ioredis';
import { createSubscriberClient, REDIS_KEYS, redisPub } from '../database/redis.js';
import { logger } from '../config/logger.js';

export interface TrackingPayload {
  order_id: string;
  status: string;
  rider: {
    lat: number;
    lng: number;
  } | null;
  eta_minutes: number | null;
  event_type?: string;
  updated_at?: string;
}

interface SseClient {
  id: string;
  res: Response;
  heartbeatTimer: NodeJS.Timeout;
}

/**
 * TrackingGateway manages SSE connections per order and bridges Redis Pub/Sub
 * so events emitted by background workers or API instances reach all subscribers.
 */
class TrackingGateway {
  private readonly subscribers = new Map<string, Set<SseClient>>();
  private redisSub: Redis | null = null;
  private initialized = false;
  private clientCounter = 0;

  public async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    this.redisSub = createSubscriberClient();
    this.redisSub.on('message', (channel: string, message: string) => {
      if (!channel.startsWith(REDIS_KEYS.TRACKING_CHANNEL_PREFIX)) return;
      const orderId = channel.slice(REDIS_KEYS.TRACKING_CHANNEL_PREFIX.length);
      try {
        const payload = JSON.parse(message) as TrackingPayload;
        this.broadcastLocal(orderId, payload);
      } catch (err) {
        logger.error({ err, channel }, 'Failed to parse tracking pubsub message');
      }
    });
  }

  public async addClient(
    orderId: string,
    res: Response,
    initialPayload: TrackingPayload
  ): Promise<() => Promise<void>> {
    await this.init();

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const clientId = `sse_${++this.clientCounter}`;
    const heartbeatTimer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 20000);

    const client: SseClient = { id: clientId, res, heartbeatTimer };

    let set = this.subscribers.get(orderId);
    const isFirstForOrder = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.subscribers.set(orderId, set);
    }
    set.add(client);

    if (isFirstForOrder && this.redisSub) {
      await this.redisSub.subscribe(`${REDIS_KEYS.TRACKING_CHANNEL_PREFIX}${orderId}`);
    }

    this.writeSseEvent(res, 'tracking', initialPayload);

    return async () => {
      clearInterval(heartbeatTimer);
      const currentSet = this.subscribers.get(orderId);
      if (currentSet) {
        currentSet.delete(client);
        if (currentSet.size === 0) {
          this.subscribers.delete(orderId);
          if (this.redisSub) {
            await this.redisSub
              .unsubscribe(`${REDIS_KEYS.TRACKING_CHANNEL_PREFIX}${orderId}`)
              .catch(() => {});
          }
        }
      }
    };
  }

  public async publishTrackingUpdate(orderId: string, payload: TrackingPayload): Promise<void> {
    await redisPub.publish(
      `${REDIS_KEYS.TRACKING_CHANNEL_PREFIX}${orderId}`,
      JSON.stringify(payload)
    );
  }

  public broadcastLocal(orderId: string, payload: TrackingPayload): void {
    const clients = this.subscribers.get(orderId);
    if (!clients || clients.size === 0) return;

    for (const client of clients) {
      if (!client.res.writableEnded) {
        this.writeSseEvent(client.res, 'tracking', payload);
      }
    }
  }

  private writeSseEvent(res: Response, eventName: string, data: unknown): void {
    res.write(`event: ${eventName}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  public async shutdown(): Promise<void> {
    for (const [, clients] of this.subscribers) {
      for (const client of clients) {
        clearInterval(client.heartbeatTimer);
        if (!client.res.writableEnded) {
          client.res.end();
        }
      }
    }
    this.subscribers.clear();
    if (this.redisSub) {
      await this.redisSub.quit().catch(() => {});
      this.redisSub = null;
    }
    this.initialized = false;
  }
}

export const trackingGateway = new TrackingGateway();
