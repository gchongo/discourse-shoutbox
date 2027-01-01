import ReviewableCreatedBy from "discourse/components/reviewable/created-by";
import { i18n } from "discourse-i18n";

// A reported moment in the review queue (/review): a link to the moment, who
// wrote it, and its words — a copy kept in the report (payload), since the
// moment may be gone by the time staff look; plain text, censored words
// already masked by the server. Core draws the rest of the row around it:
// the type, who reported it and why, and the action buttons. The chat
// plugin's reviewable/chat-message.gjs is the model.
const ReviewableShoutboxMessage = <template>
  <div class="review-item__meta-content">
    <div class="review-item__meta-label">{{i18n
        "shoutbox.reviewable_moment"
      }}</div>
    <div class="review-item__meta-topic-title">
      <a href={{@reviewable.payload.url}}>{{i18n
          "shoutbox.reviewable_open"
        }}</a>
    </div>
    <div class="review-item__meta-label">{{i18n "review.review_user"}}</div>
    <div class="review-item__meta-flagged-user">
      <ReviewableCreatedBy
        @penalties={{@reviewable.author_penalties}}
        @user={{@reviewable.target_created_by}}
      />
    </div>
  </div>
  <div class="review-item__post">
    <div class="review-item__post-content-wrapper">
      <div class="review-item__post-content reviewable-shoutbox-message">
        {{@reviewable.payload.excerpt}}
      </div>
    </div>
  </div>
</template>;

export default ReviewableShoutboxMessage;
