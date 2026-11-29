# Security Specification — Hạ Nhiên Thư Bakery Firestore Rules

## 1. Data Invariants
1. **StoreConfig (`/storeConfig/{configId}`)**: Publicly readable catalog & branding configuration; strictly writable only by verified Admin (`nhthuw.1309@gmail.com` or allowlisted `/admins/{uid}`), with bounded arrays/strings and `updatedAt == request.time`.
2. **Orders (`/orders/{orderId}`)**: Contains customer PII (`customerName`, `customerPhone`, `customerEmail`, `deliveryAddress`). Guests may create new orders ONLY with valid `paymentMethod` (`'Thanh toán khi nhận hàng (COD)'` -> `status == 'Chờ xác nhận'`, or `'Chuyển khoản ngân hàng'` -> `status == 'Chờ thanh toán'`), `emailSent == false`, valid `orderCode` regex `^HNT-[0-9]{8}-[A-Z0-9]{4}$`, bounded fields, and server timestamps. Only Admin may read, list, update status, or delete orders. Unauthenticated update is strictly forbidden except for the single atomic `emailSent: false -> true` confirmation flip when `emailError == ''` and `updatedAt == request.time`.
3. **Admins (`/admins/{adminUid}`)**: Read-only self-check (`request.auth.uid == adminUid`); no client writes allowed.

## 2. Dirty Dozen Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Ghost Field Injection on Order Create**: Payload includes extra `isPaid: true` field -> rejected by `hasOnly(...)`.
2. **Pre-Approved Status Spoofing**: Order created with `status: 'Hoàn thành'` -> rejected by `incoming().status == 'Chờ xác nhận'`.
3. **Email Sent Spoofing**: Order created with `emailSent: true` -> rejected by `incoming().emailSent == false`.
4. **Client Timestamp Forgery**: Order created with custom `createdAt` not equal to `request.time` -> rejected.
5. **Delivery Without Address**: `deliveryMethod: 'Giao hàng'` with empty `deliveryAddress: ''` -> rejected by address length check.
6. **Negative Price / Subtotal Poisoning**: `totalAmount: -50000` -> rejected by `>= 0`.
7. **Empty Items Array**: `items: []` -> rejected by `items.size() >= 1`.
8. **Oversized Note DoS**: `note` string > 500 chars -> rejected by `.size() <= 500`.
9. **Unauthenticated PII Read**: Unauthenticated `get` or `list` on `/orders` -> rejected by `isAdmin()`.
10. **Non-Admin Order Read**: Signed-in non-admin user trying `list` on `/orders` -> rejected by `isAdmin()`.
11. **Unverified Admin Email Spoof**: Signed-in token with `email == 'nhthuw.1309@gmail.com'` and `email_verified == false` (and no `/admins/{uid}` doc) -> rejected by `isAdmin()`.
12. **Unauthorized Price Tampering**: Non-admin trying `update` on `/storeConfig/main` to set prices to `0` -> rejected by `isAdmin()`.
