-- CreateEnum
CREATE TYPE "CreditPlanStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'DEFAULTED', 'CANCELED');

-- CreateEnum
CREATE TYPE "InstallmentStatus" AS ENUM ('PENDING', 'PAID', 'OVERDUE', 'CANCELED');

-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'CREDITO_CASA';

-- CreateTable
CREATE TABLE "credit_plans" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "authorized_by_seller_id" UUID NOT NULL,
    "authorized_by_user_id" UUID NOT NULL,
    "base_order_amount" DECIMAL(10,2) NOT NULL,
    "down_payment" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "down_payment_method" VARCHAR(30),
    "financed_principal" DECIMAL(10,2) NOT NULL,
    "applied_coefficient" DECIMAL(5,4) NOT NULL,
    "total_financed" DECIMAL(10,2) NOT NULL,
    "installments_count" INTEGER NOT NULL,
    "status" "CreditPlanStatus" NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "credit_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_installments" (
    "id" UUID NOT NULL,
    "credit_plan_id" UUID NOT NULL,
    "installment_number" INTEGER NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "due_date" TIMESTAMP(3) NOT NULL,
    "status" "InstallmentStatus" NOT NULL DEFAULT 'PENDING',
    "paid_at" TIMESTAMP(3),
    "paid_amount" DECIMAL(10,2),
    "collection_method" VARCHAR(30),
    "transaction_ref" VARCHAR(100),
    "receipt_url" TEXT,
    "collected_by_user_id" UUID,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "credit_installments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "credit_plans_order_id_key" ON "credit_plans"("order_id");

-- CreateIndex
CREATE INDEX "credit_plans_customer_id_status_idx" ON "credit_plans"("customer_id", "status");

-- CreateIndex
CREATE INDEX "credit_plans_authorized_by_seller_id_idx" ON "credit_plans"("authorized_by_seller_id");

-- CreateIndex
CREATE INDEX "credit_installments_status_due_date_idx" ON "credit_installments"("status", "due_date");

-- CreateIndex
CREATE UNIQUE INDEX "credit_installments_credit_plan_id_installment_number_key" ON "credit_installments"("credit_plan_id", "installment_number");

-- AddForeignKey
ALTER TABLE "credit_plans" ADD CONSTRAINT "credit_plans_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_plans" ADD CONSTRAINT "credit_plans_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_plans" ADD CONSTRAINT "credit_plans_authorized_by_seller_id_fkey" FOREIGN KEY ("authorized_by_seller_id") REFERENCES "seller_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_installments" ADD CONSTRAINT "credit_installments_credit_plan_id_fkey" FOREIGN KEY ("credit_plan_id") REFERENCES "credit_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;
