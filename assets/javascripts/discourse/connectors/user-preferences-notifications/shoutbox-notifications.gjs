import PreferenceCheckbox from "discourse/components/preference-checkbox";
import { i18n } from "discourse-i18n";

// Preferences → Notifications: the per-user switch for push notifications
// about moments (a reply to yours, a mention). Off until the user turns it
// on — the column's default. A section of the page's own kind, like the chat
// plugin's at this same outlet, right under the desktop-notification setting
// that gives the browser the permission these pushes need; the page's Save
// button persists it (UserUpdater::OPTION_ATTR carries the attribute).
const PreferencesShoutboxNotifications = <template>
  <div class="control-group shoutbox-notifications">
    <label class="control-label">{{i18n "shoutbox.title"}}</label>

    <PreferenceCheckbox
      class="pref-shoutbox-push-notifications"
      data-setting-name="user-shoutbox-push-notifications"
      @checked={{@outletArgs.model.user_option.shoutbox_push_notifications}}
      @labelKey="shoutbox.push_notifications"
    />

    <div class="instructions">{{i18n
        "shoutbox.push_notifications_description"
      }}</div>
  </div>
</template>;

export default PreferencesShoutboxNotifications;
