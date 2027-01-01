import { LinkTo } from "@ember/routing";
import dIcon from "discourse/ui-kit/helpers/d-icon";
import { i18n } from "discourse-i18n";

// The profile's primary navigation (Summary / Activity / … / Preferences)
// gains "Moments": the board built for this user (/shoutbox/u/:username).
// The outlet (user-main-nav) hands the profile's user over as `model`. A
// connector of this kind draws its own element, and the nav's is an <li>
// (core's DNavigationItem renders one), holding the link.
export default <template>
  <li class="user-main-nav-outlet shoutbox-user-nav">
    <LinkTo @model={{@model.username}} @route="shoutboxUser">
      {{dIcon "compass"}}
      <span>{{i18n "shoutbox.user_nav"}}</span>
    </LinkTo>
  </li>
</template>
