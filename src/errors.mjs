export const EXIT_CODES = {
  invalid_input: 2,
  unknown_command: 2,
  not_found: 3,
  ambiguous: 4,
  invalid_transition: 5,
  name_exists: 5,
  list_not_empty: 5,
  store_not_empty: 5,
  newer_schema: 5,
  default_list: 5,
  watch_not_active: 5,
  output_exists: 5,
  busy: 6,
  corrupt_db: 7,
  io_error: 7,
  confirmation_required: 8,
  internal: 1,
};

export class CliError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.exitCode = Object.hasOwn(EXIT_CODES, code) ? EXIT_CODES[code] : 1;
    if (extra.details !== undefined) this.details = extra.details;
    if (extra.extra) Object.assign(this, extra.extra);
  }
}

export function exitFor(code) {
  return Object.hasOwn(EXIT_CODES, code) ? EXIT_CODES[code] : 1;
}
