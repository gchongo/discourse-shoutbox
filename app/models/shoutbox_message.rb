# frozen_string_literal: true

class ShoutboxMessage < ActiveRecord::Base
  belongs_to :user
  belongs_to :reply_to,
             class_name: "ShoutboxMessage",
             optional: true,
             counter_cache: :replies_count
  has_many :shoutbox_replies,
           class_name: "ShoutboxMessage",
           foreign_key: "reply_to_id",
           dependent: :delete_all
  has_many :shoutbox_likes, dependent: :delete_all
  has_many :shoutbox_bookmarks, dependent: :delete_all

  validates :user_id, presence: true
  validates :message, presence: true
  validate :message_length_within_limit
  validate :images_within_limit
  validates :color,
            format: { with: /\A#[0-9a-fA-F]{3,8}\z/, allow_nil: true, allow_blank: true }

  # ── the forum's word lists (Watched Words in the admin) ────────────────────
  # They apply to a moment as to a post. A blocked word turns the message
  # away with core's own sentence — the validator a post gets, staged
  # authors left alone as in PostValidator. A censored word is masked
  # wherever the moment's words are shown: on the board when it is drawn
  # (the client's own censor rule, widget.js) and, from here, in the page's
  # head, the share page, a notification and a push.
  validates :message, watched_words: true, unless: -> { user&.staged? }

  # The pictures one message may hold — the composer's own limit, enforced
  # here too: a request can carry anything
  MAX_IMAGES = 4

  # What every list loads with its messages, so no row costs queries of its
  # own while it is serialized: its author, and the author of the moment it
  # answers
  LOAD_WITH = [:user, { reply_to: :user }]

  # Newest first; the controller reverses for display.
  scope :recent, -> { order(id: :desc) }

  # ── "Popular" ranking (the sidebar card and the Popular view) ──────────────
  # A moment is as hot as the likes and replies it has, faded by its age:
  # every POPULAR_HALF_LIFE it keeps half of its score, so an old favourite
  # sinks behind a new one people are responding to now. Views are left out
  # on purpose — they count feed impressions, which say how long a moment
  # has been on screen, not how good it is. Moments without likes or replies
  # score 0 and trail newest-first, so the list is never shorter than the
  # board itself. Only top-level moments are ranked: a reply is reached
  # through the moment it answers.
  POPULAR_LIKE_WEIGHT = 3
  POPULAR_REPLY_WEIGHT = 2
  POPULAR_HALF_LIFE = 30 * 24 * 60 * 60 # seconds
  POPULAR_CANDIDATES = 500 # newest moments looked at — the table is bounded

  # Every ranked moment's id, hottest first (equals go to the newer moment)
  def self.ranked_ids
    now = Time.current.to_f
    where(reply_to_id: nil)
      .order(id: :desc)
      .limit(POPULAR_CANDIDATES)
      .pluck(:id, :created_at, :like_count, :replies_count)
      .map do |id, created_at, likes, replies|
        age = [now - created_at.to_f, 0.0].max
        fade = 0.5**(age / POPULAR_HALF_LIFE)
        heat =
          (likes * POPULAR_LIKE_WEIGHT + replies * POPULAR_REPLY_WEIGHT) *
            fade
        [heat, id]
      end
      .sort_by { |heat, id| [-heat, -id] }
      .map { |_heat, id| id }
  end

  # A page of the ranking: `limit` moments from `offset` on, in rank order,
  # and whether more follow: [[moments], more]
  def self.popular(limit:, offset: 0)
    ids = ranked_ids
    window = ids.drop(offset).first(limit)
    ranked = where(id: window).includes(LOAD_WITH).index_by(&:id)
    [window.filter_map { |id| ranked[id] }, offset + limit < ids.size]
  end

  # ── views ────────────────────────────────────────────────────────────────────
  # How a moment's view count grows — by Discourse's own rule for topic views
  # (TopicViewItem.add), so the board and the forum count alike. The viewer
  # is the signed-in user — the address is not kept — else the address, and
  # counts once per moment until topic_view_duration_hours have passed (the
  # setting that governs topic views too) and again on another day. Which
  # moments were seen is the client's word (widget.js, watchViews: a moment
  # reports its card once it is on screen).
  #
  # Returns the ids that counted.
  def self.add_views(ids, ip, user_id = nil, at = nil)
    # only once per day per moment per (user || ip)
    at ||= Time.zone.today

    fresh = ids.select do |id|
      redis_key = +"shoutbox-view:#{id}:#{at}"
      if user_id
        redis_key << ":user-#{user_id}"
      else
        redis_key << ":ip-#{ip}"
      end

      # the first ask within the window is the only one that gets through
      next false unless Discourse.redis.setnx(redis_key, "1")

      Discourse.redis.expire(
        redis_key,
        SiteSetting.topic_view_duration_hours.hours,
      )
      true
    end

    where(id: fresh).update_all("views = views + 1") if fresh.any?
    fresh
  end

  # ── the moment's own page (/shoutbox/m/:id for a crawler, a link preview) ───
  # How long the page's title and description run. The title is what the
  # client gives the browser tab too (shoutboxTitle in widget.js), cut the
  # same way.
  TITLE_MAX = 60
  DESCRIPTION_MAX = 200

  # The moment's words, line by line, as the board shows them: without the
  # quoted moment and without the pictures' markdown (the page shows the
  # pictures themselves).
  def body_text
    message.to_s.gsub(QUOTE_BLOCK_RE, "").gsub(IMAGE_MD_RE, "").strip
  end

  # The words alone — list, quote and heading marks and emphasis dropped —
  # for everything that reads the moment as one line of text.
  def plain_text
    body_text
      .gsub(/^\s*(?:>|[-*+]|\d+[.)]|\#{1,6})\s+/, "")
      .gsub(/(\*\*|`|\*)([^*\n`]+)\1/, '\2')
      .gsub(/\s+/, " ")
      .strip
  end

  def page_title
    plain = WordWatcher.censor_text(plain_text)
    plain.length > TITLE_MAX ? "#{plain[0, TITLE_MAX - 1]}…" : plain
  end

  def page_description
    plain = WordWatcher.censor_text(plain_text)
    plain.length > DESCRIPTION_MAX ? "#{plain[0, DESCRIPTION_MAX - 1]}…" : plain
  end

  # The card of the moment's first link (DiscourseShoutbox::LinkPreview),
  # stored whole by the job that made it; nil takes it off. Saved without the
  # validations the words go through — nothing of the words changed, and a
  # word blocked since they were written must not keep a card from being
  # stored or removed (the pin toggle saves this way for the same reason).
  def update_link_preview!(card)
    self.link_preview = card
    save!(validate: false)
  end

  # #tags live in the message text itself (memos-style) and are the site's
  # tags: the column holds the names the site accepts for it (.resolve_tags)
  # and powers the tag filter and the tags side card. The controller fills it
  # right before a save that changed the text (assign_tags); the saves that
  # only move a counter leave it alone.

  # Keep upload_references in sync with the upload:// short urls embedded in
  # the message text. Without a reference row, core's hourly CleanUpUploads
  # job treats a shoutbox-only image as an orphan once it outlives
  # clean_orphan_uploads_grace_period_hours (default 168h) and deletes the
  # Upload record AND its file from disk — exactly what wiped the board's
  # early images on 2026-11-18. Regular posts get this protection via Post's
  # own sync; this table is plugin-owned storage, so the model does it here.
  after_save :sync_upload_references
  before_destroy :purge_upload_references

  TAG_RE = /#([a-zA-Z0-9_\-]{1,40})/

  # An address in the text — its #words and @names are nobody's
  URL_RE = %r{(?:https?://|www\.)\S+}i

  UPLOAD_SHORT_URL_RE = %r{upload://[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)?}

  # ![alt](upload://… / https://…) image markdown — doesn't count toward the
  # visible-text length limit
  IMAGE_MD_RE = /!\[[^\]\n]*\]\([^)\s]+(?:\s[^)]*)?\)/

  # [quote="@name"]…[/quote] — a reply quoting another moment
  QUOTE_BLOCK_RE = %r{\[quote[^\]]*\].*?\[/quote\]}m

  # The #words of a text that are tags — outside its links: an address may
  # hold a # of its own ("https://…/#section")
  def self.extract_tags(text)
    text
      .to_s
      .gsub(URL_RE, "")
      .scan(TAG_RE)
      .flatten
      .map(&:downcase)
      .uniq
      .first(10)
  end

  # Which of a text's #words are tags, as the site sees it. A name the site
  # already has is that tag (the column keeps the lower-cased hashtag; a
  # hidden tag — one of a staff-only tag group — is not this visitor's to
  # use). A name the site lacks becomes a new site tag when the visitor may
  # create one: by the site's own rule for topics (create tag allowed
  # groups), or for everyone / for nobody per shoutbox_new_tags. Whatever is
  # not accepted stays plain text in the message. With tagging switched off
  # on the site every #word is kept as a board-only tag, as before the two
  # were connected.
  def self.resolve_tags(names, guardian)
    names = names.map(&:downcase).uniq
    return names unless SiteSetting.tagging_enabled

    names.filter_map do |name|
      if (tag = Tag.find_by_name(name))
        next guardian.can_see_tag?(tag) ? name : nil
      end

      name if may_create_tag?(guardian) && create_site_tag(name)
    end
  end

  def self.may_create_tag?(guardian)
    case SiteSetting.shoutbox_new_tags
    when "everyone"
      true
    when "existing"
      false
    else
      guardian.can_create_tag?
    end
  end

  # A new site tag under this name — unless the site would not keep the name
  # as spelled (too long, or characters its tag rules clean up) or the name
  # is reserved: false then, and nothing is created.
  def self.create_site_tag(name)
    return false if DiscourseTagging.clean_tag(name) != name

    Tag.create!(name: name)
    true
  rescue ActiveRecord::RecordInvalid, ActiveRecord::RecordNotUnique
    false
  end

  # The text just changed (new message, edit): re-read its tags. Runs in the
  # same transaction as the save, so a tag created for this message is
  # rolled back with it when the message does not save.
  def assign_tags(guardian)
    self.tags = self.class.resolve_tags(self.class.extract_tags(message), guardian)
  end

  # The @names a text mentions — outside its links: an address may hold an @
  # of its own, and "me@example.com" names nobody.
  MENTION_RE = /(?<![\w.])@([a-zA-Z0-9_](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_])?)/

  def self.mentions_in(text)
    text.to_s.gsub(URL_RE, "").scan(MENTION_RE).flatten.map(&:downcase).uniq
  end

  # Every message id in the tree rooted at root_id — replies nest, and the
  # parent's dependent: :delete_all hard-deletes children without running
  # their destroy callbacks, so callers purge references for whole subtrees
  # up front instead of relying on per-row hooks.
  def self.subtree_ids(root_id)
    subtree_ids_for([root_id])
  end

  # The same for any set of roots
  def self.subtree_ids_for(root_ids)
    ids = root_ids.dup
    frontier = root_ids
    until frontier.empty?
      frontier = ShoutboxMessage.where(reply_to_id: frontier).where.not(id: ids).pluck(:id)
      ids.concat(frontier)
    end
    ids
  end

  # Removes whole threads: each root with every reply under it. Nothing is
  # left behind — not a reply's own replies, not the likes or the bookmarks,
  # not the upload references (so core's upload cleanup can reclaim the
  # files), not the notifications that led to a removed moment. A parent just
  # outside a removed tree gets its reply count read again. Every removed
  # moment is announced as "deleted", so the boards that show it drop it.
  # Returns the removed ids.
  def self.remove_threads!(roots)
    roots = Array(roots).map(&:to_i).uniq
    roots.select! { |id| exists?(id: id) }
    return [] if roots.empty?

    ids = subtree_ids_for(roots)
    doomed = where(id: ids).to_a
    outside_parents =
      doomed.map(&:reply_to_id).compact.uniq - ids

    UploadReference.where(target_type: name, target_id: ids).delete_all
    ShoutboxLike.where(shoutbox_message_id: ids).delete_all
    ShoutboxBookmark.where(shoutbox_message_id: ids).delete_all
    where(id: ids).delete_all

    # a reply removed from under a moment that stays: its count is read again
    outside_parents.each do |parent_id|
      count = where(reply_to_id: parent_id).count
      where(id: parent_id).update_all(replies_count: count)
    end

    # a notification names its moment by its page (DiscourseShoutbox.notify!)
    urls = ids.map { |id| "%\"url\":\"/shoutbox/m/#{id}\"%" }
    Notification
      .where(notification_type: DiscourseShoutbox::NOTIFICATION_TYPES.values)
      .where("data LIKE ANY(ARRAY[?])", urls)
      .delete_all

    doomed.each do |m|
      MessageBus.publish(
        DiscourseShoutbox::MESSAGE_BUS_CHANNEL,
        { type: "deleted", id: m.id, reply_to_id: m.reply_to_id },
      )
    end
    ids
  end

  # A deleted user's moments go with them, whole threads included. (An
  # anonymized user keeps theirs — that keeps the same user row.)
  def self.remove_user_content!(user_id)
    where(user_id: user_id)
      .order(:id)
      .pluck(:id)
      .each { |id| remove_threads!(id) }
  end

  # What a deleted user left on other people's moments — their likes and
  # their bookmarks — goes with them too, and a removed like comes off its
  # moment's count. (Run after remove_user_content!: the likes on the user's
  # own moments went with those.)
  def self.remove_user_marks!(user_id)
    liked = ShoutboxLike.where(user_id: user_id).pluck(:shoutbox_message_id)
    if liked.any?
      where(id: liked).update_all("like_count = GREATEST(like_count - 1, 0)")
    end
    ShoutboxLike.where(user_id: user_id).delete_all
    ShoutboxBookmark.where(user_id: user_id).delete_all
  end

  # Keeps the board bounded when the site asks for it
  # (shoutbox_max_stored): past that many top-level moments the oldest ones
  # that are not pinned go, each with its whole thread. 0 keeps everything.
  # Pinned moments are never removed, so the board may hold more than the
  # number.
  def self.trim_overflow!
    max = SiteSetting.shoutbox_max_stored
    return if max <= 0

    excess = where(reply_to_id: nil).count - max
    return if excess <= 0

    oldest = where(reply_to_id: nil, pinned: false).order(:id).limit(excess).pluck(:id)
    remove_threads!(oldest)
  end

  private

  # resolve each embedded short url to its Upload and rewrite the target's
  # reference set: ensure_exist! inserts the missing rows and prunes the ones
  # for images an edit just removed
  def sync_upload_references
    upload_ids =
      message
        .to_s
        .scan(UPLOAD_SHORT_URL_RE)
        .filter_map { |url| Upload.find_by(sha1: Upload.sha1_from_short_url(url))&.id }
        .uniq
    # the picture of the link preview is this moment's too — the set is
    # written whole, so a save that left it out would orphan the file
    preview = link_preview
    upload_ids << preview["upload_id"] if preview.is_a?(Hash) && preview["upload_id"]
    UploadReference.ensure_exist!(upload_ids: upload_ids, target: self)
  end

  # Nothing of this moment's tree outlives a destroy of it. The upload
  # references of every message under it go, and so do the replies nested
  # deeper than its own children, with their likes and bookmarks: delete_all
  # skips the destroy callbacks that would have done it per row, and the
  # association below only takes the first level — after this has run.
  def purge_upload_references
    ids = self.class.subtree_ids(id)
    UploadReference
      .where(target_type: self.class.name, target_id: ids)
      .delete_all
    others = ids - [id]
    return if others.empty?

    ShoutboxLike.where(shoutbox_message_id: others).delete_all
    ShoutboxBookmark.where(shoutbox_message_id: others).delete_all
    self.class.where(id: others).delete_all
  end

  def message_length_within_limit
    visible = message.to_s.gsub(IMAGE_MD_RE, "")
    if visible.length > SiteSetting.shoutbox_max_length
      errors.add(:message, :too_long, count: SiteSetting.shoutbox_max_length)
    end
  end

  def images_within_limit
    # only the message's own pictures: a reply may quote a moment, and the
    # pictures inside the quote belong to that moment
    own = message.to_s.gsub(QUOTE_BLOCK_RE, "")
    return if own.scan(IMAGE_MD_RE).length <= MAX_IMAGES

    errors.add(:message, I18n.t("shoutbox.too_many_images", count: MAX_IMAGES))
  end
end
