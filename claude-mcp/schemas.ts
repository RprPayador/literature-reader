import { z } from 'zod';

// Kept identical to the AGY server's enums so both hosts expose the same contracts.
export const LitItemTypeEnum = z.enum([
  'journalArticle',
  'conferencePaper',
  'bookSection',
  'book',
  'thesis',
  'preprint',
  'report',
  'webpage',
  'misc',
]);

export const LitReadStatusEnum = z.enum(['unread', 'reading', 'read']);

export const CitationFormatEnum = z.enum(['bibtex', 'gbt7714', 'ieee', 'apa', 'markdown', 'ris', 'csljson', 'csv']);

export const LitSortFieldEnum = z.enum([
  'updatedAt',
  'createdAt',
  'title',
  'author',
  'year',
  'publicationTitle',
  'rating',
  'readStatus',
]);

export const LitSearchCriteriaSchema = z.object({
  query: z.string().optional(),
  collectionId: z.string().optional(),
  unfiledOnly: z.boolean().optional(),
  tag: z.string().optional(),
  readStatus: LitReadStatusEnum.optional(),
  starredOnly: z.boolean().optional(),
  itemType: LitItemTypeEnum.optional(),
  yearFrom: z.string().optional(),
  yearTo: z.string().optional(),
  hasPdf: z.boolean().optional(),
  minRating: z.number().int().min(0).max(5).optional(),
  sortBy: LitSortFieldEnum.optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
});

export const LitCreatorSchema = z.object({
  firstName: z.string().default(''),
  lastName: z.string().default(''),
  creatorType: z.enum(['author', 'editor', 'translator']).default('author'),
});

export const AnnotationStyleEnum = z.enum(['highlight', 'underline', 'strike', 'area', 'note']);
export const AnnotationColorEnum = z.enum(['yellow', 'green', 'blue', 'pink', 'purple']);

export const NormalizedRectSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0).max(1),
  h: z.number().min(0).max(1),
});
