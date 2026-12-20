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

  validates :user_id, presence: true
  validates :message, presence: true
  validate :message_length_within_limit
  validates :color,
            format: { with: /\A#[0-9a-fA-F]{3,8}\z/, allow_nil: true, allow_blank: true }

  # Newest first; the controller reverses for display.
  scope :recent, -> { order(id: :desc) }

  # ── "Popular" ranking (the sidebar card) ──────────────────────────────────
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

  def self.popular(limit:)
    now = Time.current.to_f
    scored =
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

    # hottest first; equals go to the newer moment
    ids =
      scored
        .sort_by { |heat, id| [-heat, -id] }
        .first(limit)
        .map { |_heat, id| id }
    ranked = where(id: ids).index_by(&:id)
    ids.filter_map { |id| ranked[id] }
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

  UPLOAD_SHORT_URL_RE = %r{upload://[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)?}

  # ![alt](upload://… / https://…) image markdown — doesn't count toward the
  # visible-text length limit
  IMAGE_MD_RE = /!\[[^\]\n]*\]\([^)\s]+(?:\s[^)]*)?\)/

  def self.extract_tags(text)
    text.to_s.scan(TAG_RE).flatten.map(&:downcase).uniq.first(10)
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

  # Every message id in the tree rooted at root_id — replies nest, and the
  # parent's dependent: :delete_all hard-deletes children without running
  # their destroy callbacks, so callers purge references for whole subtrees
  # up front instead of relying on per-row hooks.
  def self.subtree_ids(root_id)
    ids = [root_id]
    frontier = [root_id]
    until frontier.empty?
      frontier = ShoutboxMessage.where(reply_to_id: frontier).where.not(id: ids).pluck(:id)
      ids.concat(frontier)
    end
    ids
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
    UploadReference.ensure_exist!(upload_ids: upload_ids, target: self)
  end

  def purge_upload_references
    UploadReference
      .where(target_type: self.class.name, target_id: self.class.subtree_ids(id))
      .delete_all
  end

  def message_length_within_limit
    visible = message.to_s.gsub(IMAGE_MD_RE, "")
    if visible.length > SiteSetting.shoutbox_max_length
      errors.add(:message, :too_long, count: SiteSetting.shoutbox_max_length)
    end
  end

  # Keeps the table bounded: removes everything below the newest N messages.
  # delete_all skips destroy callbacks, so the doomed rows' upload
  # references are purged here first — otherwise they'd linger and protect
  # uploads nobody can see anymore.
  def self.trim_overflow!
    max = SiteSetting.shoutbox_max_stored
    return if max <= 0

    cutoff_id = ShoutboxMessage.order(id: :desc).limit(1).offset(max - 1).pick(:id)
    return unless cutoff_id

    doomed_ids = ShoutboxMessage.where("id < ?", cutoff_id).pluck(:id)
    return if doomed_ids.empty?

    UploadReference.where(target_type: name, target_id: doomed_ids).delete_all
    ShoutboxMessage.where(id: doomed_ids).delete_all
  end
end
