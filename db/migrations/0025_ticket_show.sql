-- Ticket Show: token-only room, no free preview. NULL = not a ticket show. Fixed at creation.
ALTER TABLE videos ADD COLUMN ticket_tokens INTEGER CHECK (ticket_tokens IS NULL OR (ticket_tokens >= 1 AND ticket_tokens <= 1000));
