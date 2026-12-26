# frozen_string_literal: true

module DiscourseShoutbox
  class ShoutboxMessagesController < ::ApplicationController
    requires_plugin "discourse-shoutbox"

    before_action :ensure_shoutbox_enabled
    before_action :ensure_logged_in, only: %i[create update destroy like pin upload]

    # how many of the hottest moments the sidebar card gets to page through
    POPULAR_DISPLAYED = 20

    # HTML requests (GET /shoutbox) serve the Ember app shell — the frontend
    # route-map turns the URL into the full-page board. JSON requests get data.
    def index
      if request.format.json?
        list
      else
        render "default/empty"
      end
    end

    # The sidebar's "Popular" card: top-level moments by heat, best first —
    # likes and replies weigh, age fades them (ShoutboxMessage.popular).
    def popular
      return raise Discourse::InvalidAccess if current_user.blank? && !SiteSetting.shoutbox_anonymous_view

      render json: {
        messages: serialize_messages(ShoutboxMessage.popular(limit: POPULAR_DISPLAYED)),
      }
    end

    # Single message + its replies — powers the /shoutbox/m/:id detail page.
    def show
      return raise Discourse::InvalidAccess if current_user.blank? && !SiteSetting.shoutbox_anonymous_view

      message = ShoutboxMessage.find_by(id: params[:id])
      raise Discourse::NotFound unless message

      # the whole conversation tree under this message (nested replies too)
      replies =
        ShoutboxMessage.where(
          "id IN (
             WITH RECURSIVE tree AS (
               SELECT id FROM shoutbox_messages WHERE reply_to_id = :root
               UNION ALL
               SELECT sm.id FROM shoutbox_messages sm
                 JOIN tree t ON sm.reply_to_id = t.id
             )
             SELECT id FROM tree
           )",
          root: message.id,
        ).order(id: :desc)

      render json: {
        message: serialize_messages(message),
        replies: serialize_messages(replies),
        viewer: viewer_payload,
      }
    end

    def list
      return raise Discourse::InvalidAccess if current_user.blank? && !SiteSetting.shoutbox_anonymous_view

      # stored tag names are the lower-cased hashtags
      @tag_filter = params[:tag].to_s.presence&.downcase

      base =
        if @tag_filter
          ShoutboxMessage.where("? = ANY (tags)", @tag_filter)
        else
          ShoutboxMessage.all
        end

      messages =
        if (after_id = params[:after_id].to_i).positive?
          base.where("id > ?", after_id).order(:id).limit(
            SiteSetting.shoutbox_messages_displayed,
          )
        else
          top =
            (
              base.where(pinned: true, reply_to_id: nil).recent.limit(
                SiteSetting.shoutbox_messages_displayed,
              ).reverse +
                base.where(pinned: false, reply_to_id: nil).recent.limit(
                  SiteSetting.shoutbox_messages_displayed,
                ).reverse
            )
          replies =
            top.empty? ? [] : ShoutboxMessage.where(reply_to_id: top.map(&:id)).order(:id).to_a
          (top + replies).sort_by(&:id)
        end

      payload = { messages: serialize_messages(messages), viewer: viewer_payload }
      # a tag view also learns which site tag it is showing
      payload[:tag] = site_tag(@tag_filter) if @tag_filter
      render json: payload
    end

    def create
      return render_json_error(I18n.t("shoutbox.not_allowed")) unless guardian.can_post_shoutbox?

      RateLimiter.new(
        current_user,
        "shoutbox-create",
        SiteSetting.shoutbox_rate_limit_per_minute,
        1.minute,
      ).performed!

      message = ShoutboxMessage.new(user: current_user, message: params[:message].to_s.strip, color: sanitize_color)

      # attach the reply to its ACTUAL target — replies to comments keep
      # their own parent so the detail page can draw the X-style
      # relationship line between the two avatars
      if (reply_to_id = params[:reply_to_id].to_i).positive?
        message.reply_to_id = ShoutboxMessage.find_by(id: reply_to_id)&.id
      end

      if save_with_tags(message)
        serialized = serialize_messages(message)
        MessageBus.publish(
          DiscourseShoutbox::MESSAGE_BUS_CHANNEL,
          { type: "created", message: serialized },
        )
        ShoutboxMessage.trim_overflow!

        # notifications: parent author for replies, @mentions otherwise
        notified_ids = [current_user.id]
        if message.reply_to_id.present?
          DiscourseShoutbox.notify!(message.reply_to.user, :shoutbox_reply, current_user, message)
          notified_ids << message.reply_to.user_id
        end
        message.message.scan(/@([a-zA-Z0-9_\-.]+)/).flatten.map(&:downcase).uniq.each do |name|
          mentioned = User.find_by(username_lower: name)
          next if mentioned.nil? || notified_ids.include?(mentioned.id)
          DiscourseShoutbox.notify!(mentioned, :shoutbox_mention, current_user, message)
          notified_ids << mentioned.id
        end

        render json: { message: serialized }
      else
        render_json_error(message)
      end
    end

    # Composer image upload: stores the file through Discourse's own Upload
    # pipeline (size/type limits, SHA dedup, CDN) and hands back its
    # upload:// short URL. The client embeds it as standard image markdown —
    # no shoutbox-specific storage or columns.
    def upload
      return render_json_error(I18n.t("shoutbox.not_allowed")) unless guardian.can_post_shoutbox?

      RateLimiter.new(current_user, "shoutbox-upload", 10, 1.minute).performed!

      file = params[:file]
      return render_json_error(I18n.t("shoutbox.upload_failed")) if file.blank?

      begin
        upload =
          UploadCreator.new(
            file.tempfile,
            file.original_filename,
            type: "shoutbox",
            for_site_setting: true,
          ).create_for(current_user.id)

        if upload.errors.empty?
          render json: {
            short_url: upload.short_url,
            url: upload.url,
            width: upload.width,
            height: upload.height,
            original_filename: upload.original_filename,
          }
        else
          render_json_error(upload.errors.full_messages.join("\n"))
        end
      rescue => e
        # Logster doesn't write production_errors.log on this setup — land the
        # backtrace in production.log so upload failures are diagnosable.
        Rails.logger.error(
          "Shoutbox upload failed: #{e.class}: #{e.message}\n" +
            e.backtrace.first(15).join("\n"),
        )
        render_json_error(I18n.t("shoutbox.upload_failed"))
      end
    end

    def update
      message = ShoutboxMessage.find_by(id: params[:id])
      raise Discourse::NotFound unless message
      raise Discourse::InvalidAccess unless message.user_id == current_user.id

      message.message = params[:message].to_s.strip
      message.edited_at = Time.zone.now

      if save_with_tags(message)
        serialized = serialize_messages(message)
        MessageBus.publish(
          DiscourseShoutbox::MESSAGE_BUS_CHANNEL,
          { type: "updated", message: serialized },
        )
        render json: { message: serialized }
      else
        render_json_error(message)
      end
    end

    def like
      message = ShoutboxMessage.find_by(id: params[:id])
      raise Discourse::NotFound unless message

      like = ShoutboxLike.find_by(user: current_user, shoutbox_message: message)
      if like
        like.destroy
        message.decrement!(:like_count)
        liked = false
      else
        ShoutboxLike.create!(user: current_user, shoutbox_message: message)
        message.increment!(:like_count)
        liked = true
      end

      MessageBus.publish(
        DiscourseShoutbox::MESSAGE_BUS_CHANNEL,
        {
          type: "liked",
          id: message.id,
          like_count: message.like_count,
          liked: liked,
        },
      )
      if liked
        DiscourseShoutbox.notify!(message.user, :shoutbox_like, current_user, message)
      end
      render json: { like_count: message.like_count, liked: liked }
    end

    def pin
      raise Discourse::InvalidAccess unless current_user&.staff?

      message = ShoutboxMessage.find_by(id: params[:id])
      raise Discourse::NotFound unless message

      message.update!(pinned: !message.pinned)
      MessageBus.publish(
        DiscourseShoutbox::MESSAGE_BUS_CHANNEL,
        { type: "pinned", id: message.id, pinned: message.pinned },
      )
      render json: success_json.merge(pinned: message.pinned)
    end

    # Fire-and-forget impression counter: the client posts it once per
    # message per session when the row first scrolls into view.
    def view
      message = ShoutboxMessage.find_by(id: params[:id])
      raise Discourse::NotFound unless message

      message.increment!(:views)
      render json: success_json.merge(views: message.views)
    end

    def tags
      rows =
        ShoutboxMessage
          .joins("CROSS JOIN unnest(tags) AS tag")
          .group("tag")
          .select("tag, COUNT(*) AS count")
          .order("count DESC")
          .limit(30)
      render json: { tags: rows.map { |r| { name: r.tag, count: r.count } } }
    end

    def destroy
      message = ShoutboxMessage.find_by(id: params[:id])
      raise Discourse::NotFound unless message
      raise Discourse::InvalidAccess unless guardian.can_delete_shoutbox_message?(message)

      message.destroy!
      MessageBus.publish(DiscourseShoutbox::MESSAGE_BUS_CHANNEL, { type: "deleted", id: message.id })
      render json: success_json
    end

    private

    def ensure_shoutbox_enabled
      raise Discourse::InvalidAccess unless DiscourseShoutbox.enabled?
    end

    # Saves a message whose text just changed. Its #tags are resolved against
    # the site's tags first, in the same transaction as the save: a tag
    # created for this message is rolled back with it when the message does
    # not save. False when the message failed validation.
    def save_with_tags(message)
      ShoutboxMessage.transaction do
        message.assign_tags(guardian)
        message.save!
      end
      true
    rescue ActiveRecord::RecordInvalid
      false
    end

    # The site tag behind a tag view — its name as the site spells it, its
    # page and how many topics carry it. Nil for a #word the site has no tag
    # for: there is no tag page to show then. The count is whichever of the
    # tags table's columns this visitor may see (Tag.topic_count_column, as
    # core's own serializers read it — there is no plain topic_count column).
    def site_tag(name)
      tag = Tag.find_by_name(name)
      return nil unless tag && guardian.can_see_tag?(tag)

      {
        name: tag.name,
        url: tag.url,
        topic_count: tag.public_send(Tag.topic_count_column(guardian)),
      }
    end

    def viewer_payload
      {
        signed_in: current_user.present?,
        can_post: current_user.present? && guardian.can_post_shoutbox?,
        max_length: SiteSetting.shoutbox_max_length,
        avatar_template: current_user&.avatar_template,
        username: current_user&.username,
        staff: current_user&.staff? || false,
      }
    end

    def serialize_messages(records)
      list =
        if records.is_a?(Array) || records.is_a?(ActiveRecord::Relation)
          records
        else
          [records]
        end
      media = upload_media(list)
      result =
        list.map do |record|
          ShoutboxMessageSerializer.new(
            record,
            scope: guardian,
            root: false,
            media: media[record.id] || {},
          ).as_json
        end
      records.is_a?(Array) || records.is_a?(ActiveRecord::Relation) ? result : result.first
    end

    # Every upload:// image of the batch in ONE query: record id => { short url
    # => { url, width, height } }. The client uses the pixel size to reserve
    # the image box before the file decodes.
    def upload_media(records)
      sha1s = {}
      records.each do |record|
        record.message.to_s.scan(ShoutboxMessage::UPLOAD_SHORT_URL_RE).each do |url|
          sha1s[url] ||= Upload.sha1_from_short_url(url)
        end
      end
      return {} if sha1s.empty?

      uploads =
        Upload
          .where(sha1: sha1s.values.uniq)
          .pluck(:sha1, :url, :width, :height)
          .to_h { |sha1, url, width, height| [sha1, { url: url, width: width, height: height }] }

      records.each_with_object({}) do |record, out|
        found =
          record.message.to_s.scan(ShoutboxMessage::UPLOAD_SHORT_URL_RE).uniq.filter_map do |url|
            upload = uploads[sha1s[url]]
            [url, upload] if upload
          end
        out[record.id] = found.to_h unless found.empty?
      end
    end

    # Only accept hex color strings; anything else is dropped. Posting with a
    # color is reserved for staff for now — the column and the API stay open
    # for a later "colored messages" feature.
    def sanitize_color
      color = params[:color].to_s
      return nil unless current_user&.staff?
      return nil unless color.match?(/\A#[0-9a-fA-F]{3,8}\z/)

      color
    end
  end
end
