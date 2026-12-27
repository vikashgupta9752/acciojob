export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live: Order Dispatch and Live Tracking API',
    version: '1.0.0',
    description:
      'Production-grade modular monolith for food delivery order lifecycle, HMAC-verified payment webhooks, high-frequency Redis GEO location ingestion, concurrency-safe BullMQ dispatch, SSE live tracking, and grounded AI support.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: false },
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'Human-readable error message' },
              details: { nullable: true },
            },
          },
        },
      },
      OrderResponse: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', example: 'order_123' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          total: { type: 'number', example: 250 },
          paymentStatus: {
            type: 'string',
            enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'],
          },
          customerId: { type: 'string' },
          restaurantId: { type: 'string' },
          riderId: { type: 'string', nullable: true },
          deliveryAddress: { type: 'string' },
          deliveryLat: { type: 'number' },
          deliveryLng: { type: 'number' },
          idempotencyKey: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Service health check (PostgreSQL + Redis)',
        responses: {
          200: { description: 'Healthy' },
          503: { description: 'Unhealthy dependency' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a new user (CUSTOMER, RESTAURANT, RIDER, or ADMIN)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  name: { type: 'string' },
                  role: {
                    type: 'string',
                    enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'],
                    default: 'CUSTOMER',
                  },
                  address: { type: 'string' },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer', minimum: 1 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'User registered with JWT token' },
          409: {
            description: 'Email already exists',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate and receive JWT token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Authenticated' },
          401: { description: 'Invalid credentials' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Get authenticated user profile',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'User profile' }, 401: { description: 'Unauthorized' } },
      },
    },
    '/api/restaurants': {
      get: {
        tags: ['Restaurants'],
        summary: 'List open restaurants and available menu items',
        responses: { 200: { description: 'Restaurant list' } },
      },
    },
    '/api/restaurants/{id}/menu': {
      post: {
        tags: ['Restaurants'],
        summary: 'Add a menu item (Roles: RESTAURANT owner, ADMIN)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'price'],
                properties: {
                  name: { type: 'string' },
                  description: { type: 'string' },
                  price: { type: 'number' },
                  isAvailable: { type: 'boolean', default: true },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Menu item created' }, 403: { description: 'Forbidden' } },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Place an order idempotently (Role: CUSTOMER)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'Unique client key per checkout attempt to prevent duplicate orders',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurantId', 'items', 'deliveryLat', 'deliveryLng'],
                properties: {
                  restaurantId: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['menuItemId', 'quantity'],
                      properties: {
                        menuItemId: { type: 'string' },
                        quantity: { type: 'integer', minimum: 1 },
                      },
                    },
                  },
                  deliveryAddress: { type: 'string' },
                  deliveryLat: { type: 'number' },
                  deliveryLng: { type: 'number' },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Order placed',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          200: {
            description: 'Idempotent replay returning original order',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          400: { description: 'Validation error or missing Idempotency-Key' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details (Authorized Customer, Restaurant, Rider, or Admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'Order details',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          403: { description: 'Forbidden' },
          404: { description: 'Not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order state through validated state machine',
        description:
          'PLACED -> ACCEPTED (RESTAURANT/ADMIN, requires SUCCEEDED payment) -> READY (RESTAURANT/ADMIN, triggers async dispatch) -> PICKED_UP (assigned RIDER/ADMIN) -> DELIVERED (assigned RIDER/ADMIN).',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Transition succeeded' },
          403: { description: 'Role/ownership denied' },
          409: { description: 'Illegal state transition or unverified payment' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Subscribe to real-time SSE order tracking (Roles: Order CUSTOMER, ADMIN)',
        description:
          'Returns text/event-stream emitting `event: tracking` payloads `{ order_id, status, rider: { lat, lng } | null, eta_minutes }` on connection, rider location pings, and order status transitions.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'SSE stream (text/event-stream)',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
              },
            },
          },
          403: { description: 'Forbidden' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Process signed payment provider webhook idempotently',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1735280000,v1=<hex_hmac_sha256>' },
            description: 'HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw_body>")',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'event_123' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number', example: 250 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Webhook processed' },
          400: { description: 'Amount mismatch or malformed payload' },
          401: { description: 'Invalid signature or expired timestamp' },
          409: { description: 'Duplicate replayed webhook event ID' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping into Redis GEO (Role: RIDER owner)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', example: 30.9 },
                  lng: { type: 'number', example: 75.85 },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Location ingested' }, 403: { description: 'Forbidden' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'Fetch active pending dispatch offers for rider (Role: RIDER owner)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'Active offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          offer_id: { type: 'string' },
                          order_id: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a dispatch offer within 30s window (Role: RIDER owner)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Offer accepted and rider assigned' },
          403: { description: 'Offer belongs to another rider' },
          409: { description: 'Offer expired, order already assigned, or rider at capacity' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask AI customer support grounded in real PostgreSQL/Redis order tools',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question', 'order_id'],
                properties: {
                  question: { type: 'string', example: 'Where is my order?' },
                  order_id: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Grounded support response with delay classification' },
          403: { description: 'Forbidden to inspect another customer order' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Generate test actors (only when ENABLE_EVAL_ENDPOINTS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', example: 100 },
                  restaurants: { type: 'integer', example: 10 },
                  customers: { type: 'integer', example: 50 },
                  near: {
                    type: 'object',
                    properties: {
                      lat: { type: 'number', example: 30.9 },
                      lng: { type: 'number', example: 75.85 },
                    },
                  },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Generated actors and JWTs' }, 404: { description: 'Disabled' } },
      },
    },
  },
};
