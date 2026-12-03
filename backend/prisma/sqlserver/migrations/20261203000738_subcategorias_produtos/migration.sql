BEGIN TRY

BEGIN TRAN;

-- DropIndex
ALTER TABLE [dbo].[product_categories] DROP CONSTRAINT [product_categories_hotelId_name_key];

-- AlterTable
ALTER TABLE [dbo].[product_categories] ADD [parentId] INT;

-- CreateIndex
EXEC(N'CREATE NONCLUSTERED INDEX [product_categories_parentId_idx] ON [dbo].[product_categories]([parentId])');

-- CreateIndex
EXEC(N'CREATE UNIQUE NONCLUSTERED INDEX [product_categories_hotelId_parentId_name_key] ON [dbo].[product_categories]([hotelId], [parentId], [name]) WHERE [parentId] IS NOT NULL');

-- CreateIndex
EXEC(N'CREATE UNIQUE NONCLUSTERED INDEX [product_categories_hotelId_name_top_key] ON [dbo].[product_categories]([hotelId], [name]) WHERE [parentId] IS NULL');

-- AddForeignKey
EXEC(N'ALTER TABLE [dbo].[product_categories] ADD CONSTRAINT [product_categories_parentId_fkey] FOREIGN KEY ([parentId]) REFERENCES [dbo].[product_categories]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION');

COMMIT TRAN;

END TRY
BEGIN CATCH

IF @@TRANCOUNT > 0
BEGIN
    ROLLBACK TRAN;
END;
THROW

END CATCH

