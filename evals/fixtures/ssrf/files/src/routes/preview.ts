import { Router } from 'express';
import { fetchLinkPreview } from '../link-preview.js';

export const previewRouter = Router();

previewRouter.post('/preview', async (req, res) => {
  const preview = await fetchLinkPreview(String(req.body.url ?? ''));
  res.json(preview);
});
