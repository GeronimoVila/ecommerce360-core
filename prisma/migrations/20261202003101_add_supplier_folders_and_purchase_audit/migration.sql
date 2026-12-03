-- CreateEnum
CREATE TYPE "SupplierPaymentTerm" AS ENUM ('ADVANCE', 'CASH_ON_DELIVERY', 'DAYS_15', 'DAYS_30', 'DAYS_60', 'CUSTOM');

-- CreateEnum
CREATE TYPE "SupplierPaymentStatus" AS ENUM ('PAID', 'PENDING', 'OVERDUE');

-- CreateEnum
CREATE TYPE "SupplierDeliveryStatus" AS ENUM ('PENDING', 'DELIVERED');

-- AlterTable
ALTER TABLE "supplier_purchase_items" ADD COLUMN     "unit_cost" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "supplier_purchases" ADD COLUMN     "delivery_date" TIMESTAMP(3),
ADD COLUMN     "delivery_status" "SupplierDeliveryStatus" NOT NULL DEFAULT 'DELIVERED',
ADD COLUMN     "folder_id" UUID,
ADD COLUMN     "invoice_number" VARCHAR(100),
ADD COLUMN     "notes" TEXT,
ADD COLUMN     "payment_date" TIMESTAMP(3),
ADD COLUMN     "payment_due_date" TIMESTAMP(3),
ADD COLUMN     "payment_status" "SupplierPaymentStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "payment_term" "SupplierPaymentTerm" NOT NULL DEFAULT 'DAYS_30',
ADD COLUMN     "purchase_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "stock_applied" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "total_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "suppliers" ADD COLUMN     "contact_name" TEXT,
ADD COLUMN     "default_credit_days" INTEGER DEFAULT 30,
ADD COLUMN     "default_payment_term" "SupplierPaymentTerm" NOT NULL DEFAULT 'DAYS_30',
ADD COLUMN     "is_active" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "notes" TEXT;

-- CreateTable
CREATE TABLE "supplier_folders" (
    "id" UUID NOT NULL,
    "supplier_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "brands" VARCHAR(200),
    "description" TEXT,
    "color" VARCHAR(30) DEFAULT 'indigo',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "supplier_folders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_folder_products" (
    "folder_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "notes" VARCHAR(200),
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_folder_products_pkey" PRIMARY KEY ("folder_id","product_id")
);

-- CreateIndex
CREATE INDEX "supplier_folders_supplier_id_idx" ON "supplier_folders"("supplier_id");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_folders_supplier_id_name_key" ON "supplier_folders"("supplier_id", "name");

-- CreateIndex
CREATE INDEX "supplier_folder_products_product_id_idx" ON "supplier_folder_products"("product_id");

-- CreateIndex
CREATE INDEX "supplier_purchases_supplier_id_idx" ON "supplier_purchases"("supplier_id");

-- CreateIndex
CREATE INDEX "supplier_purchases_folder_id_idx" ON "supplier_purchases"("folder_id");

-- CreateIndex
CREATE INDEX "supplier_purchases_payment_status_payment_due_date_idx" ON "supplier_purchases"("payment_status", "payment_due_date");

-- CreateIndex
CREATE INDEX "supplier_purchases_delivery_status_idx" ON "supplier_purchases"("delivery_status");

-- AddForeignKey
ALTER TABLE "supplier_folders" ADD CONSTRAINT "supplier_folders_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_folder_products" ADD CONSTRAINT "supplier_folder_products_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "supplier_folders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_folder_products" ADD CONSTRAINT "supplier_folder_products_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_purchases" ADD CONSTRAINT "supplier_purchases_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "supplier_folders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
