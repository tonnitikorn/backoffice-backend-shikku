import { Schema, model } from 'mongoose';

/** Running number per document prefix and month, e.g. key "RT-202611" → RT-20261100062. */
export interface IDocumentSequence {
  key: string;
  seq: number;
}

const documentSequenceSchema = new Schema<IDocumentSequence>({
  key: { type: String, required: true, unique: true },
  seq: { type: Number, required: true, default: 0 },
});

export const DocumentSequence = model<IDocumentSequence>('DocumentSequence', documentSequenceSchema);
