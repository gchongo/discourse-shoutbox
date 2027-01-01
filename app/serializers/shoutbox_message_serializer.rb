# frozen_string_literal: true

class ShoutboxMessageSerializer < ::ApplicationSerializer
  attributes :id,
             :message,
             :color,
             :created_at,
             :edited_at,
             :can_delete,
             :can_edit,
             :like_count,
             :liked,
             :bookmarked,
             :edited,
             :pinned,
             :views,
             :reply_to_id,
             :reply_count,
             :reply_to_username,
             :tags,
             :media,
             :topic_links,
             :link_preview

  has_one :user, serializer: ::BasicUserSerializer, embed: :objects

  # upload:// short url => { url, width, height } for this message's images —
  # the controller resolves a whole batch in one query and hands the slice in.
  # Discourse runs active_model_serializers 0.8, where constructor options are
  # read through `options` (there is no `instance_options`).
  def media
    options[:media] || {}
  end

  # The site topics the text links to, for their cards: the address as it
  # stands in the text => { title, excerpt, replies, likes, category, url }.
  # Resolved for a whole batch by the controller, the way `media` is — and
  # the viewer's own: a topic they may not see is not in it.
  def topic_links
    options[:topic_links] || {}
  end

  # The card of the moment's first link (DiscourseShoutbox::LinkPreview):
  # { url, link, kind, site, title, text, image, embed } — the link's address
  # as it stands in the text being the key the client hides it by — or nil.
  # Read from the stored card, so it is the same for every viewer; nil too
  # while the plugin setting is off.
  def link_preview
    return nil unless SiteSetting.shoutbox_link_previews

    DiscourseShoutbox::LinkPreview.public_data(object.link_preview)
  end

  def can_delete
    return false if scope.blank? || scope.user.blank?

    scope.can_delete_shoutbox_message?(object)
  end

  def can_edit
    return false if scope.blank? || scope.user.blank?

    object.user_id == scope.user.id
  end

  # Whether the viewer liked this message. The controller asks once for the
  # whole list it serializes and hands the liked ids in (`liked_ids`, the way
  # `media` arrives); a serializer built without them asks for its message.
  def liked
    return false if scope.blank? || scope.user.blank?

    liked_ids = options[:liked_ids]
    if liked_ids
      return liked_ids.include?(object.id)
    end

    object.shoutbox_likes.exists?(user_id: scope.user.id)
  end

  # Whether the viewer kept this message, asked the way `liked` is — once for
  # the whole list (`bookmarked_ids`), or for the one message. It is the
  # viewer's alone: nothing publishes it, so the client never learns it from
  # anybody else's action.
  def bookmarked
    return false if scope.blank? || scope.user.blank?

    bookmarked_ids = options[:bookmarked_ids]
    if bookmarked_ids
      return bookmarked_ids.include?(object.id)
    end

    object.shoutbox_bookmarks.exists?(user_id: scope.user.id)
  end

  def edited
    object.edited_at.present?
  end

  def reply_count
    object.replies_count || 0
  end

  def reply_to_username
    object.reply_to&.user&.username
  end
end
