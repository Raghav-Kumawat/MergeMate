import { EventEmitter } from 'node:events';
import type { RequestHandler } from 'express';

export const orderEvents = new EventEmitter();

export function orderStreamHandler(orderId: string): RequestHandler {
  return (req, res) => {
    orderEvents.on(`order:${orderId}`, (status) => {
      res.write(`data: ${status}\n\n`);
    });
  };
}
