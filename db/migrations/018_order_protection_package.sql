-- Paket proteksi pembeli yang dipilih di checkout (utils/order-fees.ts): pasti / aman / tenang.
-- protection_fee (013) tetap nominal yang ditagih; kolom ini mencatat paketnya. NULL = tanpa proteksi.
ALTER TABLE orders
  ADD COLUMN protection_package text
    CONSTRAINT orders_protection_package_check CHECK (protection_package IN ('pasti', 'aman', 'tenang'));

-- order lama dengan proteksi = satu-satunya paket saat itu (Paket Proteksi Pasti)
UPDATE orders SET protection_package = 'pasti' WHERE protection_fee > 0;
