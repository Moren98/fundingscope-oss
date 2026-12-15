// Shared error for venue adapters (TxFlow, RISEx). kind drives the executor's reaction:
//   'unavailable' network / 5xx / 429 (retry), 'maintenance' venue halted, 'rejected' venue said no (do not retry blindly).
export class VenueError extends Error {
  constructor(venue, code, message, kind = 'rejected') {
    super(message);
    this.name = 'VenueError';
    this.venue = venue;
    this.code = code;
    this.kind = kind;
  }
}
