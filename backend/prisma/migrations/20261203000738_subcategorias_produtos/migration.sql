-- AlterTable
ALTER TABLE `product_categories` ADD COLUMN `parentId` INTEGER NULL;

-- CreateIndex
CREATE UNIQUE INDEX `product_categories_hotelId_parentId_name_key` ON `product_categories`(`hotelId`, `parentId`, `name`);

-- DropIndex
DROP INDEX `product_categories_hotelId_name_key` ON `product_categories`;

-- CreateIndex
CREATE INDEX `product_categories_parentId_idx` ON `product_categories`(`parentId`);

-- AddForeignKey
ALTER TABLE `product_categories` ADD CONSTRAINT `product_categories_parentId_fkey` FOREIGN KEY (`parentId`) REFERENCES `product_categories`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
