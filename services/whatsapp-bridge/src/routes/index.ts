import { Router, IRouter } from 'express';
import { requireApiSecret } from '../middlewares/auth';
import {
  connectWhatsApp,
  disconnectWhatsApp,
  getStatus,
  refreshStatusHandler,
  getAllStatus,
  getQrStatusHandler,
} from '../controllers/whatsappController';
import { sendMessage } from '../controllers/sendMessageController';
import { sendMedia } from '../controllers/sendMediaController';
import {
  idbProbeHandler,
  screenshotHandler,
  idbInterceptorStateHandler,
} from '../controllers/diagController';

const router: IRouter = Router();

router.use(requireApiSecret);

router.post('/whatsapp/connect', connectWhatsApp);
router.post('/whatsapp/disconnect', disconnectWhatsApp);
router.post('/whatsapp/refresh/:restaurantId', refreshStatusHandler);
router.get('/whatsapp/status', getAllStatus);
router.get('/whatsapp/status/:restaurantId', getStatus);
router.get('/whatsapp/qr-status/:restaurantId', getQrStatusHandler);

router.post('/send-message', sendMessage);
router.post('/send-media', sendMedia);

// ── Diagnostic endpoints (TEST 3 / TEST 4) ────────────────────────────────────
router.get('/diag/screenshot/:restaurantId',    screenshotHandler);
router.post('/diag/idb-probe',                  idbProbeHandler);
router.get('/diag/idb-interceptor/:restaurantId', idbInterceptorStateHandler);

export default router;
