export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static badRequest(message: string, details?: unknown) {
    return new ApiError(400, 'BAD_REQUEST', message, details);
  }
  static unauthorized(message = 'กรุณาเข้าสู่ระบบ') {
    return new ApiError(401, 'UNAUTHORIZED', message);
  }
  static forbidden(message = 'คุณไม่มีสิทธิ์ทำรายการนี้') {
    return new ApiError(403, 'FORBIDDEN', message);
  }
  static notFound(message = 'ไม่พบข้อมูล') {
    return new ApiError(404, 'NOT_FOUND', message);
  }
  static conflict(message: string, details?: unknown) {
    return new ApiError(409, 'CONFLICT', message, details);
  }
  static internal(message = 'ระบบขัดข้อง กรุณาลองใหม่อีกครั้ง') {
    return new ApiError(500, 'INTERNAL', message);
  }
}
