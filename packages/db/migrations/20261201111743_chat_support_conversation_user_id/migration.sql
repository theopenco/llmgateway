ALTER TABLE "chat_support_conversation" ADD COLUMN "user_id" text;--> statement-breakpoint
-- migrate:reviewed user_id was just added, so every row is NULL and validation reads only the small chat_support_conversation table.
ALTER TABLE "chat_support_conversation" ADD CONSTRAINT "chat_support_conversation_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;