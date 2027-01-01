# frozen_string_literal: true

# The card a moment gets for the first link in its words: what the link
# leads to is called, a line about it, a picture of it — and, for a YouTube
# or a Bilibili video, the player that shows it where the card is.
#
# Three sources. Those two video sites answer one small JSON request each
# (title, author and cover; no page to parse). Every other page goes through
# core's own link-preview engine — the one that previews links in posts
# (Onebox::Engine::AllowlistedGenericOnebox) — so a request to a site nobody
# here chose is made core's way: no address inside the network (core's
# FinalDestination refuses those), a cap on redirects, on time and on bytes.
# The picture is fetched to this site when that works (the forum's server
# reaches what a visitor's browser may not) and is left where it was
# otherwise.
#
# Nothing here runs while a moment is posted. A job calls generate_for once
# the words are saved (Jobs::GenerateShoutboxLinkPreview), and whatever
# fails costs the card, nothing else.
module DiscourseShoutbox
  module LinkPreview
    MAX_TITLE = 140
    MAX_TEXT = 200
    JSON_BYTES = 256.kilobytes
    IMAGE_BYTES = 5.megabytes
    TIMEOUT = 5
    IMAGE_TIMEOUT = 10

    # YouTube's standard cover (480 × 360, the video letterboxed inside) is
    # there for every video; the HD one only for some, and a 120 × 90
    # placeholder where it is not — hence the least width an HD fetch must
    # have to be taken for one
    YOUTUBE_COVER = "https://i.ytimg.com/vi/%s/hqdefault.jpg"
    YOUTUBE_COVER_HD = "https://i.ytimg.com/vi/%s/maxresdefault.jpg"
    HD_WIDTH = 640

    BILIBILI_SPI = "https://api.bilibili.com/x/frontend/finger/spi"
    BILIBILI_VIEW = "https://api.bilibili.com/x/web-interface/view?bvid=%s"
    # Bilibili keeps a gatekeeper: a request it cannot place — a server's
    # address with no visitor id — is answered 412 before anything is looked
    # up. The same request with the headers its own pages send, and the
    # visitor id those pages are handed on arrival (buvid3, from the
    # activation endpoint finger/spi), goes through (2027-01-01: the first
    # Bilibili link on the live site drew exactly that 412).
    BILIBILI_HEADERS =
      {
        "Referer" => "https://www.bilibili.com/",
        "Origin" => "https://www.bilibili.com",
        "Accept" => "application/json, text/plain, */*",
      }.freeze
    BILIBILI_IMAGE_HEADERS = { "Referer" => "https://www.bilibili.com/" }.freeze
    # what the API answers for a video that is deleted, or not for the public:
    # there is nothing to show or to ask again — not a card that cannot play
    BILIBILI_GONE_CODES = [-404, 62_002, 62_012].freeze

    # An address runs to the first space or bracket and keeps nothing of the
    # sentence it ends: the controller's TOPIC_LINK_* cut the topic cards'
    # addresses this way, and the widget's splitUrl cuts the same — so the
    # address stored here is, character for character, the link the client
    # hides the card behind.
    ADDRESS_RE = %r{(?:https?://|www\.)[^\p{Space}<>"`]+}i.freeze
    TAIL_RE = /[.,!?;:、。，！？；：…]+\z/.freeze
    PAIRS = [[")", "("], ["]", "["], ["）", "（"]].freeze

    YOUTUBE_ID_RE = /\A[\w-]{11}\z/.freeze
    BILIBILI_ID_RE = %r{\A/video/(BV[0-9A-Za-z]{10})}.freeze

    module_function

    # The first address in the words that leads away from this site, as it
    # stands in the text. Nil when there is none — or when every address is
    # the site's own: a topic's card stands for its address, and no other
    # page of the site needs a preview of itself.
    def address_in(text)
      text.to_s.scan(ADDRESS_RE).each do |token|
        url = address(token)
        return url if url.present? && !own_address?(url)
      end
      nil
    end

    # The job's whole work: the card for the link the moment holds now,
    # stored on the moment and told to the open boards. Nothing happens when
    # the link changed under the job (the moment was edited meanwhile, and
    # that edit queued a job of its own) or when the moment is gone.
    def generate_for(message)
      address = address_in(message.message.to_s)
      return if address.blank?

      stored = message.link_preview
      settled = stored.is_a?(Hash) && stored["url"] == address && !stored["bare"]
      return if settled

      card = build(address, user_id: message.user_id || Discourse::SystemUser.ID)

      fresh = ShoutboxMessage.find_by(id: message.id)
      return unless fresh
      return unless address_in(fresh.message.to_s) == address

      fresh.update_link_preview!(card)
      MessageBus.publish(
        DiscourseShoutbox::MESSAGE_BUS_CHANNEL,
        {
          type: "link_preview",
          id: fresh.id,
          link_preview: public_data(fresh.link_preview),
        },
      )
    rescue StandardError => e
      Rails.logger.warn("[discourse-shoutbox] link preview failed: #{e}")
    end

    # What a client may be shown of a stored card: its words masked like
    # every other word of the board (the Censored list), and nothing of
    # where the picture is kept on this site.
    def public_data(card)
      return nil unless card.is_a?(Hash) && card["title"].present?

      {
        url: card["url"],
        link: card["link"],
        kind: card["kind"],
        site: card["site"],
        title: WordWatcher.censor_text(card["title"].to_s),
        text: WordWatcher.censor_text(card["text"].to_s).presence,
        image: card["image"].presence,
        embed: card["embed"].presence,
      }.compact
    end

    # The card for one address: which source answers for it, then its
    # picture. Keys are strings — the card is stored as JSON and read back.
    def build(address, user_id:)
      url = absolute(address)
      uri = URI.parse(url)
      return nil unless uri.is_a?(URI::HTTP) && uri.host.present?
      return nil if same_site?(uri) || Onebox::DomainChecker.is_blocked?(uri.host)

      card =
        if (id = youtube_id(uri))
          youtube(id)
        elsif (bvid = bilibili_id(uri))
          bilibili(bvid)
        else
          page(url, uri.host)
        end
      return nil if card.blank?

      card["url"] = address
      card["link"] = url
      card["title"] = tidy(card["title"], MAX_TITLE)
      card["text"] = tidy(card["text"], MAX_TEXT).presence
      card["image"], card["upload_id"] =
        picture(
          card["image"],
          user_id,
          card["cover_hd"],
          card["image_headers"] || {},
        )
      card.delete("cover_hd")
      card.delete("image_headers")
      card
    end

    def address(token)
      url = token.sub(TAIL_RE, "")
      PAIRS.each do |close, open|
        while url.end_with?(close) && url.count(close) > url.count(open)
          url = url[0...-1]
        end
      end
      url
    end

    def absolute(url)
      url =~ /\Awww\./i ? "https://#{url}" : url
    end

    # An address of this site — a topic, a profile, a tag: anything the
    # router knows, on this hostname or with no hostname at all. One that
    # cannot be read as an address counts as one too: there is nothing to
    # fetch then.
    def own_address?(url)
      uri = URI.parse(absolute(url))
      return true if same_site?(uri)

      Discourse.route_for(uri).present?
    rescue URI::Error
      true
    end

    def same_site?(uri)
      host = uri.host.to_s.downcase
      host == Discourse.current_hostname.to_s.downcase
    end

    # youtube.com/watch?v=…, youtu.be/…, /shorts/…, /live/…, /embed/…, /v/…
    def youtube_id(uri)
      host = uri.host.to_s.downcase
      return nil unless host == "youtu.be" || host.end_with?("youtube.com")

      id = uri.path[%r{\A/(?:embed|shorts|live|v)/([\w-]+)}i, 1]
      id ||= uri.path[%r{\A/([\w-]+)\z}, 1] if host == "youtu.be"
      query = uri.query.to_s
      id ||= query[/\Av=([\w-]+)/, 1] || query[/&v=([\w-]+)/, 1]
      id if id&.match?(YOUTUBE_ID_RE)
    end

    def youtube(id)
      watch = "https://www.youtube.com/watch?v=#{id}"
      data =
        get_json(
          "https://www.youtube.com/oembed?format=json&url=#{CGI.escape(watch)}",
        )
      return nil unless data.is_a?(Hash) && data["title"].present?

      {
        "kind" => "video",
        "site" => "youtube.com",
        "title" => data["title"].to_s,
        "text" => data["author_name"].to_s,
        "image" => format(YOUTUBE_COVER, id),
        "cover_hd" => format(YOUTUBE_COVER_HD, id),
        "embed" => "https://www.youtube.com/embed/#{id}?autoplay=1&rel=0",
      }
    end

    def bilibili_id(uri)
      host = uri.host.to_s.downcase
      return nil unless host == "bilibili.com" || host.end_with?(".bilibili.com")

      uri.path[BILIBILI_ID_RE, 1]
    end

    def bilibili(bvid)
      video = bilibili_video(bvid)
      return nil if video == false

      embed =
        "https://player.bilibili.com/player.html?isOutside=true&bvid=#{bvid}&p=1&autoplay=1&danmaku=0"

      if video.blank?
        # the gatekeeper said no all the same (it is logged). The video still
        # plays where the card is — the player is the visitor's own request —
        # so the card is made without a name or a cover, and marked bare to be
        # asked for again the next time the moment is saved
        return {
          "kind" => "video",
          "site" => "bilibili.com",
          "title" => I18n.t("shoutbox.bilibili_video"),
          "text" => bvid,
          "image" => "",
          "embed" => embed,
          "bare" => true,
        }
      end

      embed += "&cid=#{video['cid']}" if video["cid"].present?
      {
        "kind" => "video",
        "site" => "bilibili.com",
        "title" => video["title"].to_s,
        "text" => video.dig("owner", "name").to_s,
        "image" => video["pic"].to_s.sub(/\Ahttp:/, "https:"),
        "image_headers" => BILIBILI_IMAGE_HEADERS,
        "embed" => embed,
      }
    end

    # The video's facts from Bilibili's own API: the video; nil when the site
    # would not say (it is logged — the card is made bare, to be asked for
    # again); false when the site says there is no such video to show.
    def bilibili_video(bvid)
      data =
        get_json(
          format(BILIBILI_VIEW, bvid),
          headers: BILIBILI_HEADERS,
          cookie: bilibili_cookie,
        )
      if data.is_a?(Hash) && data["code"] == 0 && data["data"].is_a?(Hash)
        video = data["data"]
        return video if video["title"].present?
      end
      return false if data.is_a?(Hash) && BILIBILI_GONE_CODES.include?(data["code"])

      Rails.logger.warn(
        "[discourse-shoutbox] link preview: bilibili gave no video for #{bvid} " \
          "(code #{data.is_a?(Hash) ? data["code"].inspect : "unknown"})",
      )
      nil
    rescue StandardError => e
      Rails.logger.warn(
        "[discourse-shoutbox] link preview: bilibili refused #{bvid}: #{e}",
      )
      nil
    end

    # The visitor id Bilibili's pages are handed on arrival, as the Cookie
    # header to send it in; nil when the activation endpoint is not reached
    def bilibili_cookie
      data = get_json(BILIBILI_SPI, headers: BILIBILI_HEADERS)
      b3 = data.is_a?(Hash) ? data.dig("data", "b_3") : nil
      b4 = data.is_a?(Hash) ? data.dig("data", "b_4") : nil
      return nil if b3.blank?

      ["buvid3=#{b3}", ("buvid4=#{b4}" if b4.present?)].compact.join("; ")
    rescue StandardError
      nil
    end

    # Any other page, read the way core reads a page it previews: the
    # title, the description and the picture its own head announces (og:*,
    # twitter:*, oEmbed — core's engine knows them all). A page that does
    # not say what it is gets no card.
    def page(url, host)
      data = Onebox::Engine::AllowlistedGenericOnebox.new(url, TIMEOUT).data
      return nil unless data.is_a?(Hash) && data[:title].present?

      image = data[:image].to_s
      image = "" unless image.match?(%r{\Ahttps?://}i)
      {
        "kind" => "page",
        "site" => host.sub(/\Awww\./, ""),
        "title" => data[:title].to_s,
        "text" => (data[:description] || data[:site_name]).to_s,
        "image" => image,
      }
    end

    # The picture, fetched to this site when that works: [what the card
    # shows, the upload's id — what keeps core's clean-up from taking the
    # file for an orphan]. The HD candidate is tried first and taken only if
    # it really is one; `headers` go with the request (a site that looks at
    # the Referer). A domain on the no-fetch list, a download that fails or
    # runs past the cap, a file the upload pipeline refuses: the card then
    # shows the picture where it was.
    def picture(src, user_id, hd_src = nil, headers = {})
      return [src, nil] if src.blank? || !SiteSetting.should_download_images?(src)

      [[hd_src, HD_WIDTH], [src, 0]].each do |candidate, least_width|
        next if candidate.blank?

        upload = store_image(candidate, user_id, headers)
        next unless upload
        next if upload.width.to_i < least_width

        return [upload.url, upload.id]
      end
      [src, nil]
    end

    def store_image(src, user_id, headers = {})
      tmp =
        FileHelper.download(
          src,
          max_file_size: IMAGE_BYTES,
          tmp_file_name: "shoutbox-link-preview",
          follow_redirect: true,
          read_timeout: IMAGE_TIMEOUT,
          extra_headers: headers,
        )
      return nil unless tmp

      upload =
        UploadCreator.new(
          tmp,
          "shoutbox-preview#{File.extname(tmp.path).presence || '.jpg'}",
          type: "shoutbox",
          origin: src,
        ).create_for(user_id)
      upload if upload&.persisted? && upload.url.present?
    rescue StandardError => e
      Rails.logger.warn(
        "[discourse-shoutbox] link preview picture not fetched: #{e}",
      )
      nil
    ensure
      tmp&.close!
    end

    # One small JSON reply, fetched core's way: the address is checked and
    # the request capped before anything leaves (FileHelper.download). The
    # headers ride along (they replace core's defaults of the same name), and
    # so does a Cookie header when `cookie` is given. A failed request raises
    # — the caller logs it with the rest.
    def get_json(url, headers: {}, cookie: nil)
      extra = cookie ? headers.merge("Cookie" => cookie) : headers
      tmp =
        FileHelper.download(
          url,
          max_file_size: JSON_BYTES,
          tmp_file_name: "shoutbox-link-preview",
          read_timeout: TIMEOUT,
          extra_headers: extra,
        )
      return nil unless tmp

      JSON.parse(tmp.read)
    ensure
      tmp&.close!
    end

    def tidy(text, max)
      text.to_s.gsub(/\s+/, " ").strip[0, max]
    end
  end
end
