# frozen_string_literal: true

# Whether a user wants a push notification for what happens to their moments
# (a reply, a mention). Off until they switch it on in Preferences →
# Notifications: notifications are the user's to ask for, never the site's to
# impose (the user's decision, 2027-01-01). The user's other notification
# settings — do not disturb, the global push level, an absent push
# subscription — still apply on top of this switch.
class AddShoutboxPushNotificationsToUserOptions < ActiveRecord::Migration[6.1]
  def change
    add_column :user_options,
               :shoutbox_push_notifications,
               :boolean,
               default: false,
               null: false
  end
end
