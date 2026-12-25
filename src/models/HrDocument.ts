import { Schema, model, Types } from 'mongoose';

/** Editable letter template. Placeholders like {{employee.fullName}} are filled in when printing. */
export interface IHrTemplate {
  _id: Types.ObjectId;
  key: string;
  name: string;
  body: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const hrTemplateSchema = new Schema<IHrTemplate>(
  {
    key: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    body: { type: String, required: true },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);

export const HrTemplate = model<IHrTemplate>('HrTemplate', hrTemplateSchema);

/** Register of letters issued (number, who, which template, the text as printed). */
export interface IHrDocument {
  _id: Types.ObjectId;
  docNo: string;
  templateId: Types.ObjectId;
  templateName: string;
  employeeId: Types.ObjectId;
  employeeName: string;
  dateKey: string;
  body: string;
  createdBy: Types.ObjectId;
  createdAt: Date;
}

const hrDocumentSchema = new Schema<IHrDocument>(
  {
    docNo: { type: String, required: true, unique: true },
    templateId: { type: Schema.Types.ObjectId, ref: 'HrTemplate', required: true },
    templateName: { type: String, required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
    employeeName: { type: String, required: true },
    dateKey: { type: String, required: true },
    body: { type: String, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const HrDocument = model<IHrDocument>('HrDocument', hrDocumentSchema);

export const DEFAULT_HR_TEMPLATES: { key: string; name: string; body: string }[] = [
  {
    key: 'salary_certificate',
    name: 'หนังสือรับรองเงินเดือน',
    body: `หนังสือรับรองเงินเดือน

{{company.name}} ขอรับรองว่า {{employee.fullName}} เลขประจำตัวประชาชน {{employee.nationalId}} เป็นพนักงานของบริษัท ตำแหน่ง {{employee.position}} เริ่มปฏิบัติงานตั้งแต่วันที่ {{employee.startDate}} จนถึงปัจจุบัน

ปัจจุบันได้รับเงินเดือนเดือนละ {{employee.rate}} บาท ({{employee.rateText}})

ออกให้ไว้ ณ วันที่ {{today}} เพื่อใช้ประกอบ {{purpose}}`,
  },
  {
    key: 'employment_certificate',
    name: 'หนังสือรับรองการทำงาน',
    body: `หนังสือรับรองการทำงาน

{{company.name}} ขอรับรองว่า {{employee.fullName}} เลขประจำตัวประชาชน {{employee.nationalId}} ได้ปฏิบัติงานกับบริษัทในตำแหน่ง {{employee.position}} ตั้งแต่วันที่ {{employee.startDate}} ถึงวันที่ {{employee.endDate}}

ระหว่างปฏิบัติงาน พนักงานผู้นี้ปฏิบัติหน้าที่ด้วยความตั้งใจ

ออกให้ไว้ ณ วันที่ {{today}}`,
  },
  {
    key: 'employment_contract',
    name: 'สัญญาจ้างงาน',
    body: `สัญญาจ้างงาน

ทำที่ {{company.name}} {{company.address}}
วันที่ {{today}}

สัญญาฉบับนี้ทำขึ้นระหว่าง {{company.name}} ซึ่งต่อไปเรียกว่า "นายจ้าง" ฝ่ายหนึ่ง กับ {{employee.fullName}} เลขประจำตัวประชาชน {{employee.nationalId}} ที่อยู่ {{employee.address}} ซึ่งต่อไปเรียกว่า "ลูกจ้าง" อีกฝ่ายหนึ่ง

ข้อ 1 นายจ้างตกลงจ้างลูกจ้างในตำแหน่ง {{employee.position}} ประจำ {{employee.branch}} เริ่มงานวันที่ {{employee.startDate}}

ข้อ 2 นายจ้างตกลงจ่ายค่าจ้าง{{employee.payTypeText}} {{employee.rate}} บาท ({{employee.rateText}}) โดยจ่ายทุกสิ้นเดือน

ข้อ 3 ทดลองงาน 119 วัน นับแต่วันเริ่มงาน

ข้อ 4 ลูกจ้างตกลงปฏิบัติตามข้อบังคับเกี่ยวกับการทำงานของนายจ้าง

ลงชื่อ ........................................ นายจ้าง
ลงชื่อ ........................................ ลูกจ้าง
ลงชื่อ ........................................ พยาน`,
  },
];
