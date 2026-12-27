import { z } from 'zod';

const orderItemInputSchema = z
  .object({
    menuItemId: z.string().min(1).optional(),
    menu_item_id: z.string().min(1).optional(),
    quantity: z.number().int().min(1).max(50),
  })
  .refine((val) => Boolean(val.menuItemId || val.menu_item_id), {
    message: 'menuItemId is required',
  })
  .transform((val) => ({
    menuItemId: (val.menuItemId ?? val.menu_item_id)!,
    quantity: val.quantity,
  }));

export const createOrderSchema = z
  .object({
    restaurantId: z.string().min(1).optional(),
    restaurant_id: z.string().min(1).optional(),
    items: z.array(orderItemInputSchema).min(1).max(50),
    deliveryAddress: z.string().min(1).max(500).optional(),
    delivery_address: z.string().min(1).max(500).optional(),
    deliveryLat: z.number().min(-90).max(90).optional(),
    delivery_lat: z.number().min(-90).max(90).optional(),
    deliveryLng: z.number().min(-180).max(180).optional(),
    delivery_lng: z.number().min(-180).max(180).optional(),
  })
  .refine((val) => Boolean(val.restaurantId || val.restaurant_id), {
    message: 'restaurantId is required',
  })
  .refine(
    (val) =>
      typeof (val.deliveryLat ?? val.delivery_lat) === 'number' &&
      typeof (val.deliveryLng ?? val.delivery_lng) === 'number',
    {
      message: 'deliveryLat and deliveryLng are required',
    }
  )
  .transform((val) => ({
    restaurantId: (val.restaurantId ?? val.restaurant_id)!,
    items: val.items,
    deliveryAddress: val.deliveryAddress ?? val.delivery_address ?? 'Customer Location',
    deliveryLat: (val.deliveryLat ?? val.delivery_lat)!,
    deliveryLng: (val.deliveryLng ?? val.delivery_lng)!,
  }));

export const updateOrderStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(500).optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
