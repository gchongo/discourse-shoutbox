# frozen_string_literal: true

require_dependency "reviewable_serializer"

# A reported moment as the review queue reads it: what the queue shows of
# every reviewable (ReviewableSerializer), plus — from the payload, a copy
# kept at report time — the moment's words, so the row still has something to
# show once the moment is gone.
class ReviewableShoutboxMessageSerializer < ReviewableSerializer
  payload_attributes :raw, :excerpt, :url

  # the row reads "flagged as <reason>", the way a reported post does
  def created_from_flag?
    true
  end
end
