// Errors with an HTTP status; the message is safe to show to the user.
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
module.exports = { HttpError };
