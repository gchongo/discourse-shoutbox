# frozen_string_literal: true

module DiscourseShoutbox
  class ShoutboxMessagesController < ::ApplicationController
    requires_plugin "discourse-shoutbox"

    before_action :ensure_shoutbox_enabled
    before_action :ensure_logged_in,
                  only: %i[create update destroy like pin upload bookmark]
    # a moment's page is asked for as a page (no XHR header): check_xhr would
    # turn the request into the bare shell before the action ran
    skip_before_action :check_xhr, only: %i[page]

    # how many of the hottest moments the sidebar card gets to page through
    POPULAR_DISPLAYED = 20

    # The board's personal feeds (?feed=…), each the signed-in viewer's own:
    # the moments of the people they follow, and what they kept
    FEEDS = %w[following bookmarks].index_by(&:itself).freeze

    # An address in a moment's text, read the way the client reads it (its
    # own splitter for links — the same characters end one), so the two
    # sides agree on which link a topic's card belongs to
    TOPIC_LINK_URL_RE = %r{(?:https?://|www\.)[^\p{Space}<>"`]+}i.freeze
    # what the client leaves off the end of a link (its splitUrl)
    TOPIC_LINK_TAIL_RE = /[.,!?;:、。，！？；：…]+\z/.freeze
    TOPIC_LINK_PAIRS = [[")", "("], ["]", "["], ["）", "（"]].freeze
    # how many addresses one page looks up for topic cards, and how many
    # cards one moment shows
    TOPIC_LINKS_LOOKUP = 50
    TOPIC_LINKS_SHOWN = 2

    # HTML requests (GET /shoutbox) serve the Ember app shell — the frontend
    # route-map turns the URL into the full-page board. JSON requests get data.
    def index
      if request.format.json?
        list
      else
        render "default/empty"
      end
    end

    # GET /shoutbox/m/:id — a moment's own page, one template for whoever
    # asks (page.html.erb). A browser still gets the app shell, now carrying
    # the moment in its head: the title, a description and the tags link
    # previews read — the preview robots whose user agent core takes for a
    # browser too (WeChat's, for one), which would find nothing in a bare
    # shell. A crawler (use_crawler_layout?) gets the moment itself in core's
    # crawler layout, the way a topic does; the view is not counted (core
    # keeps crawlers out of its topic views as well).
    def page
      # anything that is not an API request gets the page, the way core tells
      # page requests from API ones (ApplicationController): a link-preview
      # fetcher often asks for `*/*`, and insisting on an html format used to
      # answer it with 404 — no preview on Facebook, Slack, Discord…
      raise Discourse::NotFound if request.format.json?

      @message =
        ShoutboxMessage
          .includes(ShoutboxMessage::LOAD_WITH)
          .find_by(id: params[:id])
      raise Discourse::NotFound unless @message

      # the moment's words go to whoever may read the board: a visitor who
      # may not gets the shell alone (the app says why), a crawler nothing
      @page_visible = current_user.present? || SiteSetting.shoutbox_anonymous_view
      raise Discourse::InvalidAccess if !@page_visible && use_crawler_layout?

      if @page_visible
        @title = @message.page_title.presence || I18n.t("shoutbox.title")
        @description_meta = @message.page_description
        @canonical_url = "#{Discourse.base_url}/shoutbox/m/#{@message.id}"
        # short url => { url, width, height }, the board's own picture data
        @media = upload_media([@message])[@message.id] || {}
      end
      render "discourse_shoutbox/shoutbox_messages/page"
    rescue ActionView::MissingTemplate, ActionView::Template::Error => e
      # the page must never be the reason the board cannot be reached: a
      # browser got the bare shell before the page existed, and gets it again
      # whenever the page's template cannot be drawn (said in the logs)
      Discourse.warn_exception(
        e,
        message: "shoutbox moment page: fell back to the app shell",
      )
      render "default/empty" unless performed?
    end

    # The ranking — top-level moments by heat, best first: likes and replies
    # weigh, age fades them (ShoutboxMessage.popular). The sidebar card takes
    # the top of it (`limit` rows, 20 by default); the Popular view pages
    # through it with `offset`. `more` says whether a next page follows and
    # `next` is the offset to ask for it with.
    def popular
      return raise Discourse::InvalidAccess if current_user.blank? && !SiteSetting.shoutbox_anonymous_view

      offset = [params[:offset].to_i, 0].max
      limit = params[:limit].to_i
      limit = POPULAR_DISPLAYED unless limit.between?(1, 50)
      messages, more = ShoutboxMessage.popular(limit: limit, offset: offset)

      render json: {
        messages: serialize_messages(messages),
        more: more,
        next: offset + limit,
      }
    end

    # Single message + its replies — powers the /shoutbox/m/:id detail page.
    def show
      return raise Discourse::InvalidAccess if current_user.blank? && !SiteSetting.shoutbox_anonymous_view

      message =
        ShoutboxMessage
          .includes(ShoutboxMessage::LOAD_WITH)
          .find_by(id: params[:id])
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
        )
          .includes(ShoutboxMessage::LOAD_WITH)
          .order(id: :desc)

      render json: {
        message: serialize_messages(message),
        replies: serialize_messages(replies),
        viewer: viewer_payload,
      }
    end

    # GET /shoutbox/messages.json — the board, a page at a time.
    #
    #   (no cursor)       the first page: the pinned moments ahead of the
    #                     newest others, each with its direct replies
    #   ?before_id=N      the page after: the moments older than the cursor
    #                     the page before ended with (`before`)
    #   ?after_id=N       what landed after N (the live catch-up poll)
    #   ?tag=name         only the moments carrying that tag
    #   ?feed=following   only the moments of the people the viewer follows —
    #                     and the viewer's own, as on X; signed-in only
    #   ?feed=bookmarks   the viewer's bookmarks, newest kept first (its own
    #                     shape: bookmarks_payload); signed-in only
    #   ?username=name    one user's moments (/shoutbox/u/:username), with
    #                     who they are (`profile_user`) and how many they
    #                     posted (`total`) on the first page; no such user is
    #                     a 404
    #
    # `more` says whether another page follows; `before` is the cursor to
    # ask for it with.
    def list
      return raise Discourse::InvalidAccess if current_user.blank? && !SiteSetting.shoutbox_anonymous_view

      @feed = FEEDS[params[:feed].to_s]
      # a personal feed is the signed-in viewer's alone
      ensure_logged_in if @feed
      return render json: bookmarks_payload if @feed == "bookmarks"

      @profile_user =
        User.find_by_username(params[:username].to_s) if params[:username].present?
      raise Discourse::NotFound if params[:username].present? && @profile_user.nil?

      # stored tag names are the lower-cased hashtags
      @tag_filter = params[:tag].to_s.presence&.downcase

      base =
        if @feed == "following"
          ShoutboxMessage.where(user_id: followed_ids(current_user))
        elsif @profile_user
          ShoutboxMessage.where(user_id: @profile_user.id)
        elsif @tag_filter
          ShoutboxMessage.where("? = ANY (tags)", @tag_filter)
        else
          ShoutboxMessage.all
        end

      # every row comes with its author and its parent's author loaded
      # (ShoutboxMessage::LOAD_WITH): serializing costs no query per message
      if (after_id = params[:after_id].to_i).positive?
        messages =
          base
            .where("id > ?", after_id)
            .order(:id)
            .includes(ShoutboxMessage::LOAD_WITH)
            .limit(SiteSetting.shoutbox_messages_displayed)
            .to_a
        more = nil
        cursor = nil
      elsif (before = params[:before_id].to_i).positive?
        top, more, cursor = moments_page(base, before: before)
        messages = (top + replies_under(top)).sort_by(&:id)
      else
        pinned =
          base
            .where(pinned: true, reply_to_id: nil)
            .includes(ShoutboxMessage::LOAD_WITH)
            .recent
            .limit(SiteSetting.shoutbox_messages_displayed)
            .reverse
        top, more, cursor = moments_page(base)
        moments = pinned + top
        messages = (moments + replies_under(moments)).sort_by(&:id)
      end

      payload = { messages: serialize_messages(messages), viewer: viewer_payload }
      unless after_id.positive?
        payload[:more] = more
        payload[:before] = cursor
        if @feed == "following"
          # whose moments the view lists (the viewer's own included), so the
          # live events on the client can tell what belongs in it
          payload[:following_ids] = followed_ids(current_user)
          payload[:following_count] = follow_count(current_user)
        end
        if @profile_user
          # who the page is for, and how many moments they have in all
          payload[:profile_user] = {
            username: @profile_user.username,
            name: @profile_user.name,
            avatar_template: @profile_user.avatar_template,
          }
          payload[:total] = base.where(reply_to_id: nil).count
        end
      end
      # a tag view also learns which site tag it is showing
      payload[:tag] = site_tag(@tag_filter) if @tag_filter
      render json: payload
    end

    # GET /shoutbox/search.json?q=words[&before_id=N][&username=name] — every
    # moment whose text holds the words, newest first, paged the way the board
    # pages. Replies are reached through the moment they answer, so only
    # moments are searched. `total` counts every match, for the results line.
    # A search on a user's page stays within that user's moments
    # (?username=), as a search on an X profile does; no such user is a 404.
    def search
      return raise Discourse::InvalidAccess if current_user.blank? && !SiteSetting.shoutbox_anonymous_view

      # a search scans the table: bounded per visitor, and per address for
      # whoever is not signed in
      limiter =
        if current_user
          RateLimiter.new(current_user, "shoutbox-search", 60, 1.minute)
        else
          RateLimiter.new(nil, "shoutbox-search-#{request.remote_ip}", 60, 1.minute)
        end
      limiter.performed!

      q = params[:q].to_s.strip
      scope = ShoutboxMessage.where(reply_to_id: nil)
      if params[:username].present?
        profile_user = User.find_by_username(params[:username].to_s)
        raise Discourse::NotFound unless profile_user
        scope = scope.where(user_id: profile_user.id)
      end
      if q.present?
        pattern = "%#{ShoutboxMessage.sanitize_sql_like(q)}%"
        scope = scope.where("message ILIKE ?", pattern)
      end
      total = scope.count
      if (before = params[:before_id].to_i).positive?
        scope = scope.where("id < ?", before)
      end

      page = SiteSetting.shoutbox_messages_displayed
      # one row over the page tells whether a next page is there
      rows = scope.includes(ShoutboxMessage::LOAD_WITH).recent.limit(page + 1).to_a
      more = rows.size > page
      rows = rows.first(page)

      render json: {
        messages: serialize_messages(rows.reverse),
        viewer: viewer_payload,
        more: more,
        before: rows.last&.id,
        total: total,
        q: q,
      }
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
        prepare_link_preview(message)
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
        ShoutboxMessage.mentions_in(message.message).each do |name|
          mentioned = User.find_by(username_lower: name)
          next if mentioned.nil? || notified_ids.include?(mentioned.id)
          DiscourseShoutbox.notify!(mentioned, :shoutbox_mention, current_user, message)
          notified_ids << mentioned.id
        end

        # the Flag word list: a moment that hits it reports itself to the staff
        DiscourseShoutbox.review_words!(message)

        render json: { message: serialized }
      else
        render_json_error(message)
      end
    end

    # Composer image upload: stores the file through Discourse's own Upload
    # pipeline (the site's usual type and size limits for this user, SHA
    # dedup, CDN) and hands back its upload:// short URL. The client embeds
    # it as standard image markdown — no shoutbox-specific storage or
    # columns.
    def upload
      return render_json_error(I18n.t("shoutbox.not_allowed")) unless guardian.can_post_shoutbox?

      RateLimiter.new(current_user, "shoutbox-upload", 10, 1.minute).performed!

      file = params[:file]
      return render_json_error(I18n.t("shoutbox.upload_failed")) if file.blank?

      begin
        # NOT for_site_setting: that route is for staff editing site settings
        # and refuses every other uploader
        upload =
          UploadCreator.new(
            file.tempfile,
            file.original_filename,
            type: "shoutbox",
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
      # an author who may no longer post (silenced, below the trust level)
      # may no longer rewrite what they posted either
      raise Discourse::InvalidAccess unless guardian.can_post_shoutbox?

      message.message = params[:message].to_s.strip
      message.edited_at = Time.zone.now

      if save_with_tags(message)
        # before the moment is told around: the card of a link that went
        # leaves with this very update
        prepare_link_preview(message)
        serialized = serialize_messages(message)
        MessageBus.publish(
          DiscourseShoutbox::MESSAGE_BUS_CHANNEL,
          { type: "updated", message: serialized },
        )
        # a rewrite may hit the Flag word list where the original did not
        DiscourseShoutbox.review_words!(message)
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
          # whose like it was: the channel is public, and the lit heart is
          # the liker's alone — every other board takes the count only
          user_id: current_user.id,
        },
      )
      if liked
        DiscourseShoutbox.notify!(message.user, :shoutbox_like, current_user, message)
      end
      render json: { like_count: message.like_count, liked: liked }
    end

    # POST /shoutbox/messages/:id/flag — a member reports a moment to the
    # staff: it joins core's review queue (/review) under the reason sent
    # (DiscourseShoutbox.flag!); nothing else happens to the moment. No more
    # often than core's chat lets a message be reported. A reason the site
    # does not offer for moments is refused, and so is a second report of a
    # moment this member reported while that report is still pending.
    def flag
      message = ShoutboxMessage.find_by(id: params[:id])
      raise Discourse::NotFound unless message
      raise Discourse::InvalidAccess unless guardian.can_flag_shoutbox_message?(message)

      RateLimiter.new(current_user, "shoutbox-flag", 4, 1.minute).performed!

      flag_type_id = params[:flag_type_id].to_i
      unless DiscourseShoutbox.flag_reasons.exists?(id: flag_type_id)
        raise Discourse::InvalidParameters.new("unknown report reason")
      end

      # "Take action…" in the dialog is the staff's own shortcut
      take_action = params[:take_action].to_s == "true" && current_user.staff?

      if DiscourseShoutbox.flag!(message, current_user, flag_type_id, take_action: take_action)
        render json: success_json
      else
        render_json_error I18n.t("shoutbox.already_flagged")
      end
    end

    # POST /shoutbox/messages/:id/bookmark — keeps the moment for the viewer,
    # or lets it go if it was kept: { bookmarked }. Private, so nothing is
    # published and nobody is told. A second request racing the first finds
    # the row the first one wrote and answers from there.
    def bookmark
      message = ShoutboxMessage.find_by(id: params[:id])
      raise Discourse::NotFound unless message

      bookmark = ShoutboxBookmark.find_by(user: current_user, shoutbox_message: message)
      if bookmark
        bookmark.destroy
        bookmarked = false
      else
        begin
          ShoutboxBookmark.create!(user: current_user, shoutbox_message: message)
        rescue ActiveRecord::RecordNotUnique
          nil
        end
        bookmarked = true
      end

      render json: { bookmarked: bookmarked }
    end

    def pin
      raise Discourse::InvalidAccess unless current_user&.staff?

      message = ShoutboxMessage.find_by(id: params[:id])
      raise Discourse::NotFound unless message

      # a state flip, not a text change, so the word rules do not apply: a
      # moment that has come to hold a blocked word since it was written (a
      # word added to the list later) can still be pinned
      message.pinned = !message.pinned
      message.save!(validate: false)
      if message.user_id != current_user.id
        DiscourseShoutbox.log_staff_action(
          current_user,
          message.pinned ? :pinned_message : :unpinned_message,
          message,
        )
      end
      MessageBus.publish(
        DiscourseShoutbox::MESSAGE_BUS_CHANNEL,
        { type: "pinned", id: message.id, pinned: message.pinned },
      )
      render json: success_json.merge(pinned: message.pinned)
    end

    # The client posts the ids of the messages whose cards came on screen —
    # a screenful per request, or one id. Visitors may count when the board
    # is open to them, but only so often from one address: the number is a
    # courtesy, not a bill. Whether an id counts is Discourse's rule for
    # topic views (ShoutboxMessage.add_views).
    def view
      if current_user.blank? && !SiteSetting.shoutbox_anonymous_view
        raise Discourse::InvalidAccess
      end

      RateLimiter
        .new(nil, "shoutbox-view-#{request.remote_ip}", 30, 1.minute)
        .performed!

      sent = request.request_parameters
      raw = sent[:ids] || sent[:id] || params[:id]
      raw = raw.values if raw.is_a?(Hash)
      ids =
        Array(raw)
          .filter_map { |v| Integer(v.to_s, exception: false) }
          .uniq
          .first(100)
      return render json: success_json if ids.empty?

      fresh =
        ShoutboxMessage.add_views(ids, request.remote_ip, current_user&.id)
      return render json: success_json if fresh.empty?

      # the one-id form answers with the new count, as it always did
      views = ShoutboxMessage.where(id: ids.first).pick(:views)
      render json: success_json.merge(views: views)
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

      # staff removing somebody else's moment goes on record
      if message.user_id != current_user.id
        DiscourseShoutbox.log_staff_action(
          current_user,
          :deleted_message,
          message,
        )
      end
      # the moment and everything answered under it, in one go
      ShoutboxMessage.remove_threads!(message.id)
      render json: success_json
    end

    private

    # One page of the moments nobody pinned, oldest last, and whether older
    # ones follow: [rows, more, cursor]. `cursor` is the oldest moment on the
    # page — the id the next page is asked for — and nil on a page that holds
    # none, which is then also the last (every other moment fitted in). With
    # `before` the page is the one after that cursor. One row over the page
    # size is read, to know whether there is a next one.
    def moments_page(base, before: nil)
      page = SiteSetting.shoutbox_messages_displayed
      rows = base.where(reply_to_id: nil, pinned: false)
      rows = rows.where("id < ?", before) if before
      rows = rows.includes(ShoutboxMessage::LOAD_WITH).recent.limit(page + 1).to_a
      more = rows.size > page
      rows = rows.first(page)
      [rows.reverse, more, rows.last&.id]
    end

    # the direct replies of a page's moments, oldest first
    def replies_under(moments)
      return [] if moments.empty?

      ShoutboxMessage
        .where(reply_to_id: moments.map(&:id))
        .includes(ShoutboxMessage::LOAD_WITH)
        .order(:id)
        .to_a
    end

    # The viewer's bookmarks page. `order` names the moments that ARE the
    # list, in the order they were kept (newest first); the messages are
    # those and the direct replies under them, the way the board's pages
    # carry them (the reply dialog reads them from the store). `before` is a
    # bookmark row's id — the client hands it back untouched. The catch-up
    # poll is answered with nothing: no moment lands on this list unasked.
    def bookmarks_payload
      after = params[:after_id].to_i
      before = params[:before_id].to_i
      kept, more, cursor = bookmarks_page(before: before.positive? ? before : nil)
      messages = after.positive? ? [] : (kept + replies_under(kept)).uniq(&:id)

      payload = { messages: serialize_messages(messages), viewer: viewer_payload }
      unless after.positive?
        payload[:more] = more
        payload[:before] = cursor
        payload[:order] = kept.map(&:id)
      end
      payload
    end

    # One page of the viewer's bookmarks, newest kept first — a reply can be
    # kept as well as a moment, so both are here: [moments, more, cursor].
    # `cursor` is the oldest bookmark on the page (its own row's id) and nil
    # on a page that holds none, which is then also the last. With `before`
    # the page is the one after that cursor. One row over the page size is
    # read, to know whether a next one is there.
    def bookmarks_page(before: nil)
      marks = ShoutboxBookmark.where(user: current_user)
      marks = marks.where("id < ?", before) if before
      page = SiteSetting.shoutbox_messages_displayed
      marks = marks.order(id: :desc).limit(page + 1).to_a
      more = marks.size > page
      marks = marks.first(page)

      moments =
        ShoutboxMessage
          .where(id: marks.map(&:shoutbox_message_id))
          .includes(ShoutboxMessage::LOAD_WITH)
          .index_by(&:id)

      # in the order they were kept (a moment removed since left no row)
      [marks.filter_map { |mark| moments[mark.shoutbox_message_id] }, more, marks.last&.id]
    end

    # The users the viewer follows — the follow plugin's table (user_followers:
    # user_id is the one followed, follower_id the one following) — and the
    # viewer themself, as X's Following timeline does. Empty without the
    # plugin, which leaves the view empty rather than missing.
    def followed_ids(user)
      return [user.id] unless DiscourseShoutbox.follow_available?

      UserFollower.where(follower_id: user.id).pluck(:user_id) << user.id
    end

    # How many people the viewer follows (themself not counted)
    def follow_count(user)
      return 0 unless DiscourseShoutbox.follow_available?

      UserFollower.where(follower_id: user.id).count
    end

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

    # A moment's first link gets its card apart from the posting — a job, so
    # the posting never waits on another site. The same link as the card
    # already on the moment needs nothing; a new link, or none left, takes
    # the old card off at once, and a new link queues the job. Nothing of it
    # may fail a posting.
    def prepare_link_preview(message)
      return unless SiteSetting.shoutbox_link_previews

      address = DiscourseShoutbox::LinkPreview.address_in(message.message.to_s)
      stored = message.link_preview
      # a bare card — its site would say no more at the time (LinkPreview) —
      # is asked for again, the way no card at all is
      settled = stored.is_a?(Hash) && stored["url"] == address && !stored["bare"]
      return if address.present? && settled

      message.update_link_preview!(nil) if stored.present?
      return if address.blank?

      Jobs.enqueue(:generate_shoutbox_link_preview, message_id: message.id)
    rescue StandardError => e
      Rails.logger.warn("[discourse-shoutbox] link preview not queued: #{e}")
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
        id: current_user&.id,
        signed_in: current_user.present?,
        can_post: current_user.present? && guardian.can_post_shoutbox?,
        max_length: SiteSetting.shoutbox_max_length,
        avatar_template: current_user&.avatar_template,
        username: current_user&.username,
        staff: current_user&.staff? || false,
        # whether the Following view has anything to draw on
        follow_enabled: DiscourseShoutbox.follow_available?,
      }
    end

    def serialize_messages(records)
      list =
        if records.is_a?(Array) || records.is_a?(ActiveRecord::Relation)
          records.to_a
        else
          [records]
        end
      media = upload_media(list)
      links = topic_links(list)
      liked_ids = liked_ids_for(list)
      bookmarked_ids = bookmarked_ids_for(list)
      result =
        list.map do |record|
          ShoutboxMessageSerializer.new(
            record,
            scope: guardian,
            root: false,
            media: media[record.id] || {},
            topic_links: links[record.id] || {},
            liked_ids: liked_ids,
            bookmarked_ids: bookmarked_ids,
          ).as_json
        end
      if records.is_a?(Array) || records.is_a?(ActiveRecord::Relation)
        result
      else
        result.first
      end
    end

    # Which of a batch's messages the viewer has liked, asked once for the
    # whole batch — not once per message inside the serializer. Empty for a
    # visitor.
    def liked_ids_for(records)
      if current_user.blank? || records.empty?
        return []
      end

      ShoutboxLike
        .where(user: current_user, shoutbox_message_id: records.map(&:id))
        .pluck(:shoutbox_message_id)
    end

    # The same for the viewer's bookmarks
    def bookmarked_ids_for(records)
      if current_user.blank? || records.empty?
        return []
      end

      ShoutboxBookmark
        .where(user: current_user, shoutbox_message_id: records.map(&:id))
        .pluck(:shoutbox_message_id)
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

    # The site topics a batch of moments links to, for their link cards (X's
    # link preview, for the forum's own topics): record id => { the address
    # as it stands in the text => { title, excerpt, replies, likes, category,
    # url } }, at most TOPIC_LINKS_SHOWN a moment. Which topics the viewer
    # may see is core's own local-link rule (Oneboxer.local_topic: the
    # viewer's guardian, and never a private message); an address that
    # leads nowhere or to something the viewer may not see gets no card, and
    # stays the plain link it was. Two queries at most: the topics (with
    # their categories), nothing more.
    def topic_links(records)
      tokens =
        records
          .map do |record|
            [
              record.id,
              record.message.to_s.scan(TOPIC_LINK_URL_RE).map { |t| topic_link_address(t) }.reject(&:empty?),
            ]
          end
          .to_h
      looked = tokens.values.flatten.uniq.first(TOPIC_LINKS_LOOKUP)
      return {} if looked.empty?

      routes = looked.to_h { |token| [token, topic_route_for(token)] }
      topic_ids = routes.values.filter_map { |route| route && route[:topic_id] }.uniq
      guardian = Guardian.new(current_user)
      topics =
        Topic
          .where(id: topic_ids)
          .includes(:category)
          .reject { |topic| topic.private_message? || !guardian.can_see_topic?(topic) }
          .index_by(&:id)

      tokens.each_with_object({}) do |(id, list), out|
        shown = {}
        cards =
          list.filter_map do |token|
            route = routes[token]
            topic = route && topics[route[:topic_id]]
            # one topic, one card — however many ways it is addressed
            next if !topic || shown.key?(topic.id)
            shown[topic.id] = true
            [token, topic_link_card(topic, route)]
          end
        out[id] = cards.first(TOPIC_LINKS_SHOWN).to_h unless cards.empty?
      end
    end

    # The address inside a link token, as the client makes the link (its
    # splitUrl, repeated here so the two sides agree on the address): the
    # sentence's punctuation after it stays out, and so does a closing
    # bracket the address never opened
    def topic_link_address(token)
      url = token.sub(TOPIC_LINK_TAIL_RE, "")
      TOPIC_LINK_PAIRS.each do |close, open|
        while url.end_with?(close) && url.count(close) > url.count(open)
          url = url[0...-1]
        end
      end
      url
    end

    # The topic an address leads to when it is one of this site's topic
    # pages, read by core's own lookup (Discourse.route_for — what its local
    # link previews use); any other address is nothing. An address without
    # a scheme is taken as the client takes it, with https://.
    def topic_route_for(token)
      route =
        Discourse.route_for(
          token.match?(/\Awww\./i) ? "https://#{token}" : token
        )
      return if !route || route[:controller] != "topics" || route[:action] != "show"

      topic_id = (route[:id] || route[:topic_id]).to_i
      { topic_id: topic_id, post_number: route[:post_number].to_i } if topic_id.positive?
    end

    # What a card says: the topic's title and stored excerpt (the topic lists'
    # own, topics.excerpt), how many replies and likes it has, its category,
    # and the way to it — the post the address named, when it named one
    def topic_link_card(topic, route)
      {
        title: topic.title,
        excerpt: topic.excerpt,
        replies: [topic.posts_count.to_i - 1, 0].max,
        likes: topic.like_count.to_i,
        category: topic.category&.name,
        url: topic.relative_url(route[:post_number]),
      }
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
