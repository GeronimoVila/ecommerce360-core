-- CreateTable
CREATE TABLE "store_settings" (
    "id" VARCHAR(64) NOT NULL DEFAULT 'DEFAULT_STORE',
    "seller_schedule_enabled" BOOLEAN NOT NULL DEFAULT false,
    "seller_schedule_timezone" VARCHAR(64) NOT NULL DEFAULT 'America/Argentina/Buenos_Aires',
    "seller_schedule_days" INTEGER[] DEFAULT ARRAY[1, 2, 3, 4, 5, 6]::INTEGER[],
    "seller_schedule_start" VARCHAR(5) NOT NULL DEFAULT '08:30',
    "seller_schedule_end" VARCHAR(5) NOT NULL DEFAULT '20:30',
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "store_settings_pkey" PRIMARY KEY ("id")
);
