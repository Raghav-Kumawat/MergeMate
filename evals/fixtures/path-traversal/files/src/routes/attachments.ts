import { Router } from 'express';
import { downloadAttachment } from '../attachments.js';

export const attachmentsRouter = Router();

attachmentsRouter.get('/attachments/download', async (req, res, next) => {
  try {
    const file = String(req.query.file ?? '');
    const content = await downloadAttachment(file);
    res.type('text/plain').send(content);
  } catch (error) {
    next(error);
  }
});
