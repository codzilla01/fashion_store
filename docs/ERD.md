# ERD ومخطط البيانات

## العلاقات

```mermaid
erDiagram
  BRANCHES ||--o{ PRODUCTS : owns
  CATEGORIES ||--o{ PRODUCTS : classifies
  BRANDS ||--o{ PRODUCTS : labels
  SEASONS ||--o{ PRODUCTS : season
  PRODUCTS ||--|{ PRODUCT_VARIANTS : has
  SIZES ||--o{ PRODUCT_VARIANTS : size
  COLORS ||--o{ PRODUCT_VARIANTS : color
  PRODUCT_VARIANTS ||--o{ INVENTORY_MOVEMENTS : moves
  PRODUCT_VARIANTS ||--o{ INVENTORY_BALANCES : balance
  PRODUCT_VARIANTS ||--o{ INVOICE_LINES : sold_as
  INVOICES ||--|{ INVOICE_LINES : includes
  INVOICES ||--|{ PAYMENTS : paid_by
  CUSTOMERS ||--o{ INVOICES : buys
  INVOICES ||--o{ RETURN_DOCUMENTS : original_sale
  RETURN_DOCUMENTS ||--|{ RETURN_LINES : includes
  RETURN_DOCUMENTS ||--o{ RETURN_REFUNDS : refunds
  RETURN_DOCUMENTS ||--o| EXCHANGE_GROUPS : exchange
  EXCHANGE_GROUPS }o--|| INVOICES : replacement_sale
  SUPPLIERS ||--o{ PURCHASE_ORDERS : receives
  PURCHASE_ORDERS ||--|{ PURCHASE_ORDER_LINES : requests
  PURCHASE_ORDERS ||--o{ GOODS_RECEIPTS : fulfilled_by
  GOODS_RECEIPTS ||--|{ GOODS_RECEIPT_LINES : contains
  GOODS_RECEIPT_LINES ||--o{ INVENTORY_MOVEMENTS : posts
  USERS ||--o{ USER_BRANCH_ROLES : assigned
  ROLES ||--o{ USER_BRANCH_ROLES : grants
  ROLES ||--o{ ROLE_PERMISSIONS : contains
  USERS ||--o{ AUDIT_LOG : acts
  USERS ||--o{ EMPLOYEE_SHIFTS : works
  USERS ||--o{ COMMISSION_ENTRIES : earns
  INVOICES ||--o{ COMMISSION_ENTRIES : produces
  CUSTOMERS ||--o{ LOYALTY_LEDGER : earns_or_uses
  BRANCHES ||--o{ SYSTEM_SETTINGS : configures
  BRANCHES ||--o{ BACKUP_JOBS : snapshots
  BRANCHES ||--o{ IMPORT_BATCHES : imports
```

## الجداول والقيود المحورية

كل جداول المعاملات/الكتالوج/المخزون تحمل `branch_id`؛ الجداول العامة مثل `roles` و`permissions` لا تحتاجه. المبالغ أعداد صحيحة `*_minor` (EGP piasters)، والوقت UTC ISO-8601، والمعرّفات UUID نصية.

### الفرع والهوية

- `branches`: إعداد العملة والضريبة وشمول السعر واللغة/المنطقة ومعلومات الفرع.
- `users`: username فريد و`password_phc` من Argon2id، حالة نشطة.
- `roles`, `permissions`, `role_permissions`: تعريف RBAC.
- `user_branch_roles`: grant مستخدم/دور على فرع؛ يسمح بأدوار متعددة مستقبلًا.
- `employees`, `employee_shifts`, `sales_commission_rules`, `commission_entries`: بيانات موظف ودوام اختياري وعمولة قابلة للضبط. الكاشير لا يقرأ تكلفة/ربح/عمولة.

### الكتالوج والمتغيرات

- `categories`, `brands`, `seasons`: قوائم الفرع؛ أسماء عربية/إنجليزية.
- `products`: الاسم/الوصف والوصف المحلي للصورة، الفئة والعلامة والموسم، سعر أساس وتكلفة أساس، active/archive.
- `sizes`: جدول مقاسات قابل للتهيئة (XS–XXL كخط بداية، ويمكن فئة أطفال/One size/أحذية).
- `colors`: اسم عربي/إنجليزي وcolor code.
- `product_variants`: SKU مستقل لكل (product, size, color)، باركود، سعر/تكلفة override اختياري، `reorder_level` مستقل وactive.
- قيود: `UNIQUE(branch_id, sku)`, `UNIQUE(branch_id, barcode)` (NULL مسموح قبل توليد باركود)، و`UNIQUE(product_id, size_id, color_id)`؛ للمتغيرات التي لا تملك لونًا يُستخدم لون «بدون لون» بدل NULL لتفادي كسر uniqueness.
- `product_images`: ملف محلي داخل مجلد media مع MIME/sha256؛ لا مسار شبكي.

### المخزون والمشتريات

- `inventory_balances`: projection لكل `(branch_id, variant_id, bucket)`؛ bucket من `SELLABLE`, `DAMAGED`, `QUARANTINE`. البيع يخصم SELLABLE فقط.
- `inventory_movements`: دفتر append-only، النوع/الكمية الموقعة/تكلفة اللقطة/السبب/source/actor/operation UUID/idempotency key. كل حركات الاستلام/البيع/المرتجع/الجرد تُربط بمصدرها.
- `stock_counts`, `stock_count_lines`: جلسة جرد ورصيد متوقع ومعدود وفرق؛ الفرق ينشئ حركة لا overwrite.
- `suppliers`: بيانات مورد، بيانات اتصال/عنوان مشفرة أو مشفّرة على مستوى DB.
- `purchase_orders`, `purchase_order_lines`: أمر شراء، SKU، كمية مطلوبة/مستلمة، cost snapshot.
- `goods_receipts`, `goods_receipt_lines`: استلام جزئي/كامل؛ كل سطر ينشئ حركة مخزون بنفس transaction.

### المبيعات والمدفوعات

- `invoices`: رقم فرع فريد، مفتاح idempotency، كاشير/عميل اختياري، وقت وحالة، snapshot totals/subtotal/discount/tax، branch tax basis.
- `invoice_lines`: variant، qty، سعر/تكلفة snapshot، الخصم والضريبة، الاسم/المقاس/اللون كما طُبع وقتها. ممنوع تعديل/حذف سطر فاتورة معتمدة؛ التصحيح بعكس/مرتجع.
- `payments`: عدة صفوف لكل فاتورة؛ `CASH`, `CARD`, `WALLET`, `STORE_CREDIT`، كل مبلغ موجب، مرجع دفع مشفر عند الحاجة. لا يخزن PAN/CVV.
- `cash_shifts`, `cash_drawer_movements`: اختيارية في MVP، لتسوية الصندوق والوردية.
- `print_jobs`: فاتورة/قالب/عرض 58 أو 80mm/حالة الطباعة ومحاولات. الطباعة لا تدخل في transaction البيع.

### العملاء والولاء

- `customers`: اسم/هاتف/ملاحظات/تفضيلات مشفرة؛ `phone_lookup_hmac` للبحث exact؛ consent/created_at.
- `loyalty_ledger`: نقاط موقعة event-based `EARN/REDEEM/ADJUST/EXPIRE`, سبب/فاتورة؛ الرصيد يُجمع من الدفتر ولا يُخزَّن في عمود.
- استبدال النقاط: `REDEEM` بسالب النقاط يُكتب داخل معاملة البيع بنفس مفتاح الفاتورة، ويُخصم ما يعادلها (`points × redeem_value_minor`) من إجمالي الفاتورة قبل تسوية الدفعات؛ النقاط لا تُستهلك أكثر من الرصيد ولا أكثر من قيمة الفاتورة ولا تحت الحد الأدنى الذي يضبطه المالك. عند إرجاع الفاتورة تُعاد النقاط المستبدلة (`ADJUST`) مع عكس النقاط المكتسبة (`REVERSAL`). إجمالي الفاتورة يبقى سعر البضاعة، والقيمة النقدية للنقاط تظهر كتسوية (`LOYALTY_POINTS`) في ملخص دفتر اليوم محسوبة من `loyalty_ledger` و`loyalty_settings`، لا كصف في `payments` (طرق `payments` محدودة بـ`CHECK` ولا تُوسَّع بإعادة بناء الجدول في مهاجرة إضافية).

### المرتجعات والاستبدالات

- `return_documents`: فاتورة أصلية إلزامية، نوع `RETURN/EXCHANGE`, سبب/فاعل/حالة/إجمالي مسترد، فاتورة استبدال اختيارية.
- `return_lines`: invoice line أصلية، SKU وqty، reason، condition `UNOPENED/NEW_TAGS/WORN/DAMAGED`, disposition `RESTOCK/DAMAGED/QUARANTINE/DISCARD`, قيمة رد snapshot.
- `return_refunds`: مبلغ/وسيلة رد؛ يسجل خروج النقد/رد البطاقة/المحفظة، لا يتجاوز المبلغ المؤهل.
- `exchange_groups`: ربط return document بفاتورة الاستبدال وفرق السعر والتسوية. بيع البديل فاتورة جديدة؛ الفرق الموجب يدفع، والسالب يعاد وفق السياسة.
- حركة المخزون موجبة إلى `SELLABLE` فقط للقطعة التي سمح فحصها؛ القطعة غير الصالحة تسجل في bucket غير قابل للبيع أو تُشطب.

### دفتر اليوم والجرد (migration 0008)

- `daily_ledger_entries`: سطر واحد لكل حدث مالي/تشغيلي. `entry_type` محدود بـ`CHECK` إلى `SALE, RETURN, EXCHANGE, CASH_IN, CASH_OUT, STOCK_COUNT, GOODS_RECEIPT, IMPORT_COMMITTED, BACKUP_CREATED, BACKUP_RESTORED, DAY_CLOSE`; `cash_effect_minor` موقَّع (موجب دخول، سالب خروج)، `reference` يحمل معرّف المستند (أو `DAY_OPEN` لتغذية بداية اليوم)، `document_total_minor`/`tax_minor` قيم المستند، `details_json` تفاصيل بلا PII، `day` اليوم المحلي، `previous_hash`/`event_hash` لسلسلة التجزئة، `UNIQUE(branch_id, idempotency_key)`. يوجد فهرس `(branch_id, day, occurred_at)`. triggers ترفض `UPDATE`/`DELETE`.
- `daily_closings`: إغلاق واحد لكل يوم، `UNIQUE(branch_id, day)`؛ يخزّن `counted_cash_minor` و`expected_cash_minor` و`variance_minor` و`ledger_head_hash` (رأس السلسلة قبل سطر `DAY_CLOSE`) وملاحظات ≤500 حرف ومن أنشأه ومتى. غير قابل للتعديل ولا للحذف.
- `stock_counts` (موسَّع في 0008): `client_request_key` فريد لكل فرع لترحيل idempotent، `count_no` (`SC-YYYYMMDD-NNNN`)، `status`, سبب، من أنشأه ومتى، و`posted_at`. بعد الترحيل تصبح السطور والرأس غير قابلة للتعديل (triggers).
- `stock_count_lines`: الرصيد المتوقع وقت الترحيل و`counted_quantity`، و`difference_quantity` **عمود محسوب** (`counted − expected`)؛ قيد `UNIQUE(stock_count_id, variant_id, bucket)` يمنع سطرين لنفس التركيبة.
- الصلاحيات المزروعة: `ledger.read` للكاشير والمدير والمالك، و`cash.manage` للمدير والمالك فقط.

### لوحة المالك والمصادقة

- `owner_credentials`: مفتاح WebAuthn عام لكل بصمة مسجَّلة (credential id، COSE key، counter، signer type)، مع حالة تفعيل وسجل إبطال؛ لا يوجد أي secret.
- `owner_credential_challenges`: تحدي عشوائي واحد الاستخدام مرتبط بطلب تسجيل/تأكيد، صالح 3 دقائق، ويُحذف أو يُستهلك بعد كل محاولة.
- `owner_sessions`: جلسة لوحة المالك المنفصلة (وقت البدء، آخر نشاط، idle timeout 15 دقيقة، طريقة الدخول password/biometric، بصمة مرتبطة إن وُجدت).
- `owner_failed_attempts`: عدّاد المحاولات الفاشلة ونافذة القفل (5 محاولات خلال 10 دقائق) لكل مستخدم/جهاز، والقفل لا يُلغى بإعادة التشغيل لأن العدّاد محفوظ.
- `owner_license_activations`: سجل تفعيل الرخصة من اللوحة مع البصمة ونتيجة الفحص.

### التدقيق والإعدادات والنسخ والاستيراد

- `audit_log`: actor/branch/time/action/entity/reason و`prev_hash`/`event_hash`; append-only، لا PII في details.
- `system_settings`: إعدادات فرع versioned؛ سياسة الخصم والضريبة والمرتجعات وساعة القفل. مفاتيح سياسة المرتجعات المستخدمة اليوم: `returns_policy.window_days` (14 افتراضيًا)، `returns_policy.allow_discounted_items`، `returns_policy.restock_states`.
- `backup_jobs`: نتيجة/وقت/إصدار schema/حجم/checksum/وجهة منقحة؛ لا يخزن مفاتيح أو كلمات مرور.
- `import_batches`, `import_rows`: مصدر/checksum، مراجع الصفوف وحالتها/أخطاء التحقق قبل الاعتماد.
- `schema_migrations`: version/checksum/time.

## ملف SQL

`apps/pos-desktop/src-tauri/migrations/0001_initial.sql` هو تعريف أولي قابل للتطبيق. يجب تشغيله في transaction بعد فتح اتصال SQLCipher بمفتاح صحيح. جميع القيود المهمة مذكورة أيضًا هنا كي يكون ERD قابلًا للمراجعة. 

## قواعد النزاهة

1. لا يوجد `products.stock_qty` إجمالي بديل عن `product_variants`؛ الرصيد دومًا SKU/مقاس/لون/فرع.
2. الرصيد الفعلي المستمد من حركات دفترية، لا من edits صامتة.
3. أسعار الفاتورة والضريبة والتكلفة لقطات immutable وقت البيع.
4. المفاتيح الفريدة/idempotency ومعاملات SQLite تمنع بيع/حركة مكررة.
5. FK وCHECK وUNIQUE تدعم تحقق البرنامج؛ API يفحص الصلاحية والحالة قبل الإدخال.
