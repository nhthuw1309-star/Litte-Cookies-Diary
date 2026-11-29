import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  DEFAULT_STORE_CONFIG,
  formatVnd,
  generateOrderCode,
  HERO_PLATE_IMAGE,
  LEGACY_HERO_IMAGE,
  parseShapePrice,
  PAYMENT_METHODS,
  SIZE_M_RAW_UPLOADED,
  SIZE_M_UPLOADED_IMAGE,
  type OrderItemPayload,
  type PaymentMethod,
  type StoreConfig,
} from './src/data/storeDefaults.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface FirebaseProjectConfig {
  projectId: string;
  firestoreDatabaseId: string;
}

function loadFirebaseProjectConfig(): FirebaseProjectConfig {
  const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
  const raw = fs.readFileSync(configPath, 'utf-8');
  const parsed = JSON.parse(raw) as FirebaseProjectConfig;
  return {
    projectId: parsed.projectId,
    firestoreDatabaseId: parsed.firestoreDatabaseId || '(default)',
  };
}

const firebaseInfo = loadFirebaseProjectConfig();

type FirestoreValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { timestampValue: string }
  | { nullValue: null }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

function decodeFirestoreValue(val: FirestoreValue | undefined): unknown {
  if (!val) return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return val.booleanValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map((v) => decodeFirestoreValue(v));
  }
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    const fields = val.mapValue.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

function normalizeStoreConfig(raw: Partial<StoreConfig>): StoreConfig {
  const merged: StoreConfig = {
    ...DEFAULT_STORE_CONFIG,
    ...raw,
    roundCookies:
      Array.isArray(raw.roundCookies) && raw.roundCookies.length > 0
        ? raw.roundCookies
        : DEFAULT_STORE_CONFIG.roundCookies,
    packs:
      Array.isArray(raw.packs) && raw.packs.length > 0
        ? raw.packs
        : DEFAULT_STORE_CONFIG.packs,
    shapeCookies:
      Array.isArray(raw.shapeCookies) && raw.shapeCookies.length > 0
        ? raw.shapeCookies
        : DEFAULT_STORE_CONFIG.shapeCookies,
    sweetMixBag: raw.sweetMixBag
      ? { ...DEFAULT_STORE_CONFIG.sweetMixBag, ...raw.sweetMixBag }
      : DEFAULT_STORE_CONFIG.sweetMixBag,
  };

  if (merged.heroImageUrl === LEGACY_HERO_IMAGE) {
    merged.heroImageUrl = HERO_PLATE_IMAGE;
  }
  merged.packs = merged.packs.map((p) =>
    p.id === 'size-m' &&
    (p.imageUrl === '/assets/cookies/pack-size-m.png' ||
      p.imageUrl === SIZE_M_RAW_UPLOADED)
      ? { ...p, imageUrl: SIZE_M_UPLOADED_IMAGE }
      : p
  );

  return merged;
}

async function fetchAuthoritativeConfig(): Promise<StoreConfig> {
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    firebaseInfo.projectId
  )}/databases/${encodeURIComponent(
    firebaseInfo.firestoreDatabaseId
  )}/documents/storeConfig/main`;

  try {
    const res = await fetch(url, { method: 'GET' });
    if (!res.ok) {
      return DEFAULT_STORE_CONFIG;
    }
    const docJson = (await res.json()) as {
      fields?: Record<string, FirestoreValue>;
    };
    if (!docJson.fields) return DEFAULT_STORE_CONFIG;

    const decoded: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(docJson.fields)) {
      decoded[key] = decodeFirestoreValue(val);
    }
    return normalizeStoreConfig(decoded as Partial<StoreConfig>);
  } catch {
    return DEFAULT_STORE_CONFIG;
  }
}

function clip(value: unknown, maxLen: number): string {
  return String(value ?? '')
    .trim()
    .slice(0, maxLen);
}

function resolveWeb3FormsKey(config: StoreConfig): {
  key: string;
  source: 'env' | 'storeConfig' | 'none';
} {
  const envKey = (process.env.WEB3FORMS_ACCESS_KEY || '').trim();
  if (envKey && !envKey.includes('DÁN_MÃ_ACCESS_KEY')) {
    return { key: envKey, source: 'env' };
  }
  const cfgKey = (config.web3formsAccessKey || '').trim();
  if (cfgKey && !cfgKey.includes('DÁN_MÃ_ACCESS_KEY')) {
    return { key: cfgKey, source: 'storeConfig' };
  }
  return { key: '', source: 'none' };
}

interface IncomingCartSelection {
  category: 'pack' | 'shape' | 'mix-bag';
  productId: string;
  flavors?: string[];
  isMixed?: boolean;
  quantity: number;
}

function priceAndBuildItems(
  selections: IncomingCartSelection[],
  config: StoreConfig
): { items: OrderItemPayload[]; subtotal: number; totalAmount: number } {
  if (!Array.isArray(selections) || selections.length === 0) {
    throw new Error('Giỏ hàng đang trống.');
  }

  const validFlavorNames = config.roundCookies.map((c) => c.name);
  const built: OrderItemPayload[] = [];

  for (const sel of selections.slice(0, 30)) {
    const qty = Math.max(1, Math.min(99, Math.floor(Number(sel.quantity) || 0)));
    if (qty < 1) {
      throw new Error('Số lượng sản phẩm không hợp lệ.');
    }

    if (sel.category === 'pack') {
      const pack = config.packs.find((p) => p.id === sel.productId);
      if (!pack) {
        throw new Error(`Không tìm thấy gói bánh "${sel.productId}".`);
      }

      const requestedFlavors = Array.isArray(sel.flavors)
        ? sel.flavors
            .map((f) => clip(f, 60))
            .filter((f) => validFlavorNames.includes(f))
        : [];
      const uniqueFlavors = Array.from(new Set(requestedFlavors));
      const finalFlavors =
        uniqueFlavors.length > 0
          ? uniqueFlavors
          : [config.roundCookies[0]?.name || 'Chocolate'];

      const isMixed = Boolean(config.mixFeeEnabled && finalFlavors.length > 1);
      const mixFee = isMixed ? Number(config.mixFeeAmount) || 0 : 0;
      const unitPrice = Number(pack.price) || 0;

      built.push({
        title: `Round Cookies · ${pack.sizeLabel}`,
        sizeLabel: `${pack.weightLabel} (${pack.estimatedCount})`,
        flavors: finalFlavors,
        isMixed,
        mixFee,
        unitPrice,
        quantity: qty,
        lineTotal: (unitPrice + mixFee) * qty,
      });
    } else if (sel.category === 'shape') {
      const shape = config.shapeCookies.find((s) => s.id === sel.productId);
      if (!shape) {
        throw new Error(`Không tìm thấy sản phẩm tạo hình "${sel.productId}".`);
      }
      const numericPrice = parseShapePrice(shape.priceText);
      if (numericPrice === null) {
        throw new Error(`Sản phẩm "${shape.name}" đang ở chế độ báo giá Liên hệ.`);
      }
      built.push({
        title: `Shape Cookies · ${shape.name}`,
        sizeLabel: `${shape.quantityText} · ${shape.sizeText}`,
        flavors: ['Bơ vani tạo hình'],
        isMixed: false,
        mixFee: 0,
        unitPrice: numericPrice,
        quantity: qty,
        lineTotal: numericPrice * qty,
      });
    } else if (sel.category === 'mix-bag') {
      const unitPrice = Number(config.sweetMixBag.price) || 0;
      built.push({
        title: clip(config.sweetMixBag.title, 120),
        sizeLabel: clip(config.sweetMixBag.contents.join(' + '), 40) || 'Sweet Mix Bag',
        flavors: ['Mix sẵn trong túi quà'],
        isMixed: false,
        mixFee: 0,
        unitPrice,
        quantity: qty,
        lineTotal: unitPrice * qty,
      });
    } else {
      throw new Error('Loại sản phẩm không hợp lệ.');
    }
  }

  const subtotal = built.reduce((sum, it) => sum + it.unitPrice * it.quantity, 0);
  const totalAmount = built.reduce((sum, it) => sum + it.lineTotal, 0);

  return { items: built, subtotal, totalAmount };
}

function buildMobileOrderEmailBody(params: {
  orderCode: string;
  createdAtMs: number;
  status: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  deliveryMethod: 'Giao hàng' | 'Tự đến lấy';
  deliveryAddress: string;
  paymentMethod: PaymentMethod;
  preferredTime: string;
  note: string;
  items: OrderItemPayload[];
  subtotal: number;
  totalAmount: number;
  shopName: string;
}): string {
  const timeStr = new Date(params.createdAtMs).toLocaleString('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour12: false,
  });

  const totalMixFee = params.items.reduce(
    (sum, item) => sum + (item.isMixed ? item.mixFee * item.quantity : 0),
    0
  );

  const itemLines = params.items.map((item, idx) => {
    const flavorPart =
      item.flavors.length > 0 ? item.flavors.join(', ') : 'Tiêu chuẩn';
    const mixPart =
      item.isMixed && item.mixFee > 0
        ? ` | Phụ thu mix: +${formatVnd(item.mixFee)}/hộp`
        : '';
    return [
      `${idx + 1}. ${item.title}`,
      `   • Size: ${item.sizeLabel}`,
      `   • Vị: ${flavorPart}${mixPart}`,
      `   • Số lượng: ${item.quantity} | Thành tiền: ${formatVnd(item.lineTotal)}`,
    ].join('\n');
  });

  return [
    `ĐƠN HÀNG MỚI – ${params.shopName.toUpperCase()}`,
    `Mã đơn: #${params.orderCode}`,
    `Thời gian đặt: ${timeStr}`,
    `Trạng thái: ${params.status}`,
    `Phương thức thanh toán: ${params.paymentMethod}`,
    ``,
    `KHÁCH HÀNG`,
    `• Họ tên: ${params.customerName}`,
    `• SĐT / Zalo: ${params.customerPhone}`,
    `• Email: ${params.customerEmail || 'Không cung cấp'}`,
    `• Nhận bánh: ${params.deliveryMethod}`,
    `• Địa chỉ: ${
      params.deliveryMethod === 'Giao hàng'
        ? params.deliveryAddress
        : 'Khách tự đến lấy'
    }`,
    `• Thanh toán: ${params.paymentMethod}`,
    `• Thời gian mong muốn: ${params.preferredTime || 'Sớm nhất có thể'}`,
    `• Ghi chú: ${params.note || 'Không có'}`,
    ``,
    `DANH SÁCH BÁNH`,
    ...itemLines,
    ``,
    `Tạm tính tiền bánh: ${formatVnd(params.subtotal)}`,
    `Phụ phí mix vị: ${formatVnd(totalMixFee)}`,
    `TỔNG THANH TOÁN: ${formatVnd(params.totalAmount)}`,
  ].join('\n');
}

async function sendViaWeb3Forms(
  accessKey: string,
  subject: string,
  fromName: string,
  replyTo: string,
  paymentMethod: PaymentMethod,
  message: string
): Promise<{ ok: boolean; error: string }> {
  try {
    const response = await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'HaNhienThu-Cookies-Server/1.0',
      },
      body: JSON.stringify({
        access_key: accessKey,
        subject,
        from_name: fromName,
        replyto: replyTo,
        payment_method: paymentMethod,
        message,
      }),
    });

    const text = await response.text();
    let parsed: { success?: boolean; message?: string } = {};
    try {
      parsed = JSON.parse(text) as { success?: boolean; message?: string };
    } catch {
      return {
        ok: false,
        error: `Phản hồi Web3Forms không hợp lệ (HTTP ${response.status})`,
      };
    }

    if (!response.ok || !parsed.success) {
      return {
        ok: false,
        error: parsed.message || `Web3Forms HTTP ${response.status}`,
      };
    }

    return { ok: true, error: '' };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Lỗi kết nối Web3Forms',
    };
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/email-status', async (_req, res) => {
    const config = await fetchAuthoritativeConfig();
    const resolved = resolveWeb3FormsKey(config);
    res.json({
      configured: Boolean(resolved.key),
      source: resolved.source,
    });
  });

  app.post('/api/orders/prepare', async (req, res) => {
    try {
      const body = req.body as {
        customerName?: string;
        customerPhone?: string;
        customerEmail?: string;
        deliveryMethod?: string;
        deliveryAddress?: string;
        paymentMethod?: string;
        preferredTime?: string;
        note?: string;
        items?: IncomingCartSelection[];
      };

      const customerName = clip(body.customerName, 120);
      const customerPhone = clip(body.customerPhone, 30);
      const customerEmail = clip(body.customerEmail, 120);
      const deliveryMethod: 'Giao hàng' | 'Tự đến lấy' =
        body.deliveryMethod === 'Tự đến lấy' ? 'Tự đến lấy' : 'Giao hàng';
      const deliveryAddress =
        deliveryMethod === 'Giao hàng'
          ? clip(body.deliveryAddress, 300)
          : 'Khách tự đến lấy';
      const rawPayment = clip(body.paymentMethod, 80);
      if (!PAYMENT_METHODS.includes(rawPayment as PaymentMethod)) {
        res
          .status(400)
          .json({ error: 'Vui lòng chọn phương thức thanh toán.' });
        return;
      }
      const paymentMethod = rawPayment as PaymentMethod;
      const initialStatus =
        paymentMethod === 'Chuyển khoản ngân hàng'
          ? 'Chờ thanh toán'
          : 'Chờ xác nhận';
      const preferredTime = clip(body.preferredTime, 120);
      const note = clip(body.note, 500);

      if (!customerName) {
        res.status(400).json({ error: 'Vui lòng nhập họ và tên khách hàng.' });
        return;
      }
      if (customerPhone.replace(/\D/g, '').length < 8) {
        res
          .status(400)
          .json({ error: 'Vui lòng nhập số điện thoại hợp lệ (ít nhất 8 số).' });
        return;
      }
      if (deliveryMethod === 'Giao hàng' && deliveryAddress.length < 4) {
        res
          .status(400)
          .json({ error: 'Vui lòng nhập đầy đủ địa chỉ nhận bánh.' });
        return;
      }

      const config = await fetchAuthoritativeConfig();
      const priced = priceAndBuildItems(body.items || [], config);
      const orderCode = generateOrderCode();

      res.json({
        ok: true,
        preparedOrder: {
          orderCode,
          customerName,
          customerPhone,
          customerEmail,
          deliveryMethod,
          deliveryAddress,
          paymentMethod,
          preferredTime,
          note,
          items: priced.items,
          subtotal: priced.subtotal,
          totalAmount: priced.totalAmount,
          status: initialStatus,
        },
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Dữ liệu đơn hàng không hợp lệ.',
      });
    }
  });

  app.post('/api/orders/notify', async (req, res) => {
    try {
      const body = req.body as {
        orderCode?: string;
        customerName?: string;
        customerPhone?: string;
        customerEmail?: string;
        deliveryMethod?: string;
        deliveryAddress?: string;
        paymentMethod?: string;
        preferredTime?: string;
        note?: string;
        status?: string;
        createdAtMs?: number;
        items?: OrderItemPayload[];
        subtotal?: number;
        totalAmount?: number;
      };

      const orderCode = clip(body.orderCode, 32);
      if (!/^HNT-[0-9]{8}-[A-Z0-9]{4}$/.test(orderCode)) {
        res.status(400).json({ ok: false, error: 'Mã đơn hàng không hợp lệ.' });
        return;
      }

      const config = await fetchAuthoritativeConfig();
      const resolved = resolveWeb3FormsKey(config);

      if (!resolved.key) {
        res.json({
          ok: false,
          error:
            'Chưa cấu hình Web3Forms Access Key trên máy chủ hoặc trong Quản trị (/admin).',
        });
        return;
      }

      const items = Array.isArray(body.items) ? body.items.slice(0, 30) : [];
      if (items.length === 0) {
        res.status(400).json({ ok: false, error: 'Đơn hàng không có sản phẩm.' });
        return;
      }

      const deliveryMethod: 'Giao hàng' | 'Tự đến lấy' =
        body.deliveryMethod === 'Tự đến lấy' ? 'Tự đến lấy' : 'Giao hàng';
      const rawPayment = clip(body.paymentMethod, 80);
      const paymentMethod: PaymentMethod = PAYMENT_METHODS.includes(
        rawPayment as PaymentMethod
      )
        ? (rawPayment as PaymentMethod)
        : 'Thanh toán khi nhận hàng (COD)';
      const defaultStatus =
        paymentMethod === 'Chuyển khoản ngân hàng'
          ? 'Chờ thanh toán'
          : 'Chờ xác nhận';

      const emailMessage = buildMobileOrderEmailBody({
        orderCode,
        createdAtMs: Number(body.createdAtMs) || Date.now(),
        status: clip(body.status || defaultStatus, 40),
        customerName: clip(body.customerName, 120),
        customerPhone: clip(body.customerPhone, 30),
        customerEmail: clip(body.customerEmail, 120),
        deliveryMethod,
        deliveryAddress: clip(body.deliveryAddress, 300),
        paymentMethod,
        preferredTime: clip(body.preferredTime, 120),
        note: clip(body.note, 500),
        items,
        subtotal: Number(body.subtotal) || 0,
        totalAmount: Number(body.totalAmount) || 0,
        shopName: config.shopName || 'Hạ Nhiên Thư',
      });

      const result = await sendViaWeb3Forms(
        resolved.key,
        `[ĐƠN HÀNG MỚI] – Mã đơn hàng #${orderCode}`,
        `${config.shopName || 'Hạ Nhiên Thư'} Website`,
        clip(body.customerEmail, 120) || config.contactEmail || 'nhthuw.1309@gmail.com',
        paymentMethod,
        emailMessage
      );

      res.json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Lỗi máy chủ khi gửi email.',
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

void startServer();
