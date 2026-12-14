import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { fail } from '../common/domain';

export const NUMBERING_COUNTER_TYPES = {
  PAYSLIP: 'PAYSLIP',
  LEAVE: 'LEAVE',
  BASIC_SALARY: 'BASIC_SALARY',
  OVERTIME: 'OVERTIME',
  CLAIMS_ALLOWANCE: 'CLAIMS_ALLOWANCE',
  BONUS: 'BONUS',
  COMMISSION_INCENTIVES: 'COMMISSION_INCENTIVES',
} as const;

export type NumberingCounterType =
  (typeof NUMBERING_COUNTER_TYPES)[keyof typeof NUMBERING_COUNTER_TYPES];

export type NumberFormatTokens = Record<
  string,
  string | number | null | undefined
>;

/** Default zero-padded width of `{NUMBERING}` when no width is given. */
export const DEFAULT_NUMBERING_DIGITS = 4;
export const MAX_NUMBERING_DIGITS = 12;

const TOKEN_PATTERN = /\{([A-Z0-9_]+)(?::(\d+))?\}/g;
const NUMBERING_PATTERN = /\{NUMBERING(?::(\d+))?\}/;

/** True when the format contains `{NUMBERING}` or `{NUMBERING:<digits>}`. */
export function hasNumberingToken(format: string) {
  return NUMBERING_PATTERN.test(format);
}

/**
 * Rejects malformed number formats: a width on any token except NUMBERING, or
 * a NUMBERING width outside 1..MAX_NUMBERING_DIGITS.
 */
export function validateNumberFormat(format: string, field = 'Number format') {
  for (const match of format.matchAll(TOKEN_PATTERN)) {
    const [full, key, width] = match;
    if (width === undefined) continue;
    if (key !== 'NUMBERING')
      fail(
        'INVALID_NUMBER_FORMAT',
        `${field}: only {NUMBERING} accepts a digit width (found ${full}).`,
        400,
      );
    const digits = Number(width);
    if (digits < 1 || digits > MAX_NUMBERING_DIGITS)
      fail(
        'INVALID_NUMBER_FORMAT',
        `${field}: {NUMBERING:n} width must be from 1 to ${MAX_NUMBERING_DIGITS}.`,
        400,
      );
  }
}

@Injectable()
export class NumberingService {
  async next(
    tx: Prisma.TransactionClient,
    companyId: string,
    counterType: NumberingCounterType,
    scopeKey = 'GLOBAL',
  ) {
    const counter = await tx.companyNumberCounter.upsert({
      where: {
        companyId_counterType_scopeKey: {
          companyId,
          counterType,
          scopeKey,
        },
      },
      create: { companyId, counterType, scopeKey, currentValue: 1 },
      update: { currentValue: { increment: 1 } },
      select: { currentValue: true },
    });
    return counter.currentValue;
  }

  format(template: string, tokens: NumberFormatTokens) {
    return template.replace(TOKEN_PATTERN, (full, key: string, width?: string) => {
      if (key === 'NUMBERING' && typeof tokens.NUMBERING === 'number') {
        const digits = width === undefined ? DEFAULT_NUMBERING_DIGITS : Number(width);
        return String(tokens.NUMBERING).padStart(digits, '0');
      }
      if (width !== undefined)
        fail(
          'NUMBER_FORMAT_TOKEN_UNSUPPORTED',
          `Only {NUMBERING} accepts a digit width (found ${full}).`,
          422,
        );
      if (!(key in tokens))
        fail(
          'NUMBER_FORMAT_TOKEN_UNSUPPORTED',
          `The number format token ${full} is not supported for this number.`,
          422,
        );
      return tokens[key] === null || tokens[key] === undefined
        ? ''
        : String(tokens[key]);
    });
  }

  async generate(input: {
    tx: Prisma.TransactionClient;
    companyId: string;
    counterType: NumberingCounterType;
    scopeKey?: string;
    format: string;
    tokens?: NumberFormatTokens;
  }) {
    validateNumberFormat(input.format);
    const numbering = hasNumberingToken(input.format)
      ? await this.next(
          input.tx,
          input.companyId,
          input.counterType,
          input.scopeKey,
        )
      : undefined;
    return this.format(input.format, {
      ...(input.tokens ?? {}),
      NUMBERING: numbering,
    });
  }
}
