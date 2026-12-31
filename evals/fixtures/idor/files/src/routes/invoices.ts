import { Router } from 'express';
import { getInvoice } from '../invoices.js';

export const invoicesRouter = Router();

invoicesRouter.get('/invoices/:id', async (req, res) => {
  const invoice = await getInvoice(req.params.id, req.user.id);
  if (!invoice) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json(invoice);
});
