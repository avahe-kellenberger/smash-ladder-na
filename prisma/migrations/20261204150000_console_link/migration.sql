CREATE TABLE "ConsoleLink" (
    "code" TEXT NOT NULL,
    "secretHash" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "userId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConsoleLink_pkey" PRIMARY KEY ("code")
);

CREATE TABLE "ConsoleLinkLimit" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConsoleLinkLimit_pkey" PRIMARY KEY ("key")
);

CREATE UNIQUE INDEX "ConsoleLink_secretHash_key" ON "ConsoleLink"("secretHash");

CREATE INDEX "ConsoleLink_expiresAt_idx" ON "ConsoleLink"("expiresAt");

ALTER TABLE "ConsoleLink" ADD CONSTRAINT "ConsoleLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
