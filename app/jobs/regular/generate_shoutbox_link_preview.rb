# frozen_string_literal: true

module Jobs
  # The card of a moment's first link (DiscourseShoutbox::LinkPreview): made
  # here, apart from the posting, so a moment never waits on another site —
  # and whatever goes wrong is this job's to log, never the moment's.
  class GenerateShoutboxLinkPreview < ::Jobs::Base
    sidekiq_options queue: "low"

    def execute(args)
      return unless SiteSetting.shoutbox_link_previews

      message = ShoutboxMessage.find_by(id: args[:message_id])
      return unless message

      DiscourseShoutbox::LinkPreview.generate_for(message)
    end
  end
end
