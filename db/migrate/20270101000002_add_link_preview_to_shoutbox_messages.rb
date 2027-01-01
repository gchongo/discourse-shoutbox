# frozen_string_literal: true

# What the card under a moment shows for the first link in its words: the
# page's or the video's title, a line about it, its picture and, for a
# video, where its player lives (DiscourseShoutbox::LinkPreview). Filled in
# apart from the posting, by a job — so a moment is never saved waiting on
# another site — and empty until then, and for good when the link led
# nowhere. One JSON column, not several: the job writes the whole card at
# once and nothing reads one field of it on its own.
class AddLinkPreviewToShoutboxMessages < ActiveRecord::Migration[6.1]
  def change
    add_column :shoutbox_messages, :link_preview, :jsonb
  end
end
