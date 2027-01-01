# frozen_string_literal: true

class CreateShoutboxBookmarks < ActiveRecord::Migration[6.1]
  def change
    create_table :shoutbox_bookmarks do |t|
      t.integer :user_id, null: false
      t.integer :shoutbox_message_id, null: false
      t.timestamps
    end

    # a moment is kept once per user; the same index answers "which of these
    # has this user kept" for a whole page, and pages the user's own list
    add_index :shoutbox_bookmarks, [:user_id, :shoutbox_message_id], unique: true
    # a moment's bookmarks go with the moment (ShoutboxMessage.remove_threads!)
    add_index :shoutbox_bookmarks, :shoutbox_message_id
  end
end
