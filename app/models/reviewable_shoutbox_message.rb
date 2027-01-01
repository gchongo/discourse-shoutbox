# frozen_string_literal: true

# A reported moment in the review queue (/review): what a member sends with
# "Report" on a moment, and what the Flag word list raises on its own
# (DiscourseShoutbox.review_words!). The model is the chat plugin's
# Chat::ReviewableMessage — content that is not a post, handled by core's
# queue: the row, the scores, the history and the staff counters are core's;
# only the actions are the plugin's to say.
#
# While a report is pending the moment stays as it is (nothing hides it, as
# with a chat message); staff decide with the actions below.
class ReviewableShoutboxMessage < Reviewable
  include ReviewableActionBuilder

  # The moment the report is about. Moments are deleted for good, and a
  # report may outlive its subject — the payload keeps a copy of the words.
  def shoutbox_message
    @shoutbox_message ||= target || ShoutboxMessage.find_by(id: target_id)
  end

  def flagged_by_user_ids
    @flagged_by_user_ids ||= reviewable_scores.map(&:user_id)
  end

  # The flag statistics look for the post behind a reviewable; there is none
  def post
    nil
  end

  def build_combined_actions(actions, guardian, args)
    return unless pending?

    # nothing left to act on: the report can only be dismissed
    if shoutbox_message.blank?
      return build_action(actions, :ignore, icon: "xmark")
    end

    agree =
      actions.add_bundle(
        "#{id}-agree",
        icon: "thumbs-up",
        label: "reviewables.actions.agree.title",
      )
    build_action(actions, :agree_and_delete, icon: "trash-can", bundle: agree)
    build_action(actions, :agree_and_keep_message, icon: "far-eye", bundle: agree)

    disagree =
      actions.add_bundle(
        "#{id}-disagree",
        icon: "far-eye",
        label: "reviewables.actions.disagree_bundle.title",
      )
    build_action(actions, :disagree, icon: "far-eye", bundle: disagree)
    build_action(actions, :ignore, icon: "xmark", bundle: disagree)
  end

  # The moment and everything answered under it go, the way the board's own
  # Delete removes them — on record when it was somebody else's
  def perform_agree_and_delete(performed_by, _args)
    message = shoutbox_message
    return create_result(:success) if message.blank?

    if message.user_id != performed_by.id
      DiscourseShoutbox.log_staff_action(performed_by, :deleted_message, message)
    end
    ShoutboxMessage.remove_threads!(message.id)
    agree
  end

  def perform_agree_and_keep_message(performed_by, _args)
    agree
  end

  def perform_disagree(performed_by, _args)
    disagree
  end

  def perform_ignore(performed_by, _args)
    ignore
  end

  private

  # Each outcome closes the report and credits the reporters' accuracy
  # counters, as a decision on a post's flags does (ReviewableFlaggedPost)
  def agree
    create_result(:success, :approved) do |result|
      result.update_flag_stats = { status: :agreed, user_ids: flagged_by_user_ids }
      result.recalculate_score = true
    end
  end

  def disagree
    create_result(:success, :rejected) do |result|
      result.update_flag_stats = { status: :disagreed, user_ids: flagged_by_user_ids }
      result.recalculate_score = true
    end
  end

  def ignore
    create_result(:success, :ignored) do |result|
      result.update_flag_stats = { status: :ignored, user_ids: flagged_by_user_ids }
    end
  end
end
