# frozen_string_literal: true

# A moment one user keeps for later — the board's own bookmark (ShoutboxLike's
# shape, one row per user and moment). Private by nature: there is no count to
# show, nothing is published, nobody is told. Only the Bookmarks view reads
# these rows, newest kept first.
class ShoutboxBookmark < ActiveRecord::Base
  belongs_to :user
  belongs_to :shoutbox_message

  validates :user_id, uniqueness: { scope: :shoutbox_message_id }
end
