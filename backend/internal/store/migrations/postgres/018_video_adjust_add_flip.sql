-- The viewer can mirror a photo or video horizontally and/or vertically next
-- to rotating it; like rotation it is saved per media. Nothing is mirrored
-- for existing rows.
ALTER TABLE video_adjust ADD COLUMN IF NOT EXISTS flip_h BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE video_adjust ADD COLUMN IF NOT EXISTS flip_v BOOLEAN NOT NULL DEFAULT FALSE;
