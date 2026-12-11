import { describe, it, expect, beforeAll } from 'vitest';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { mayHoldConstraints } from '../src/extraction/constraints';
import type { Edge, ExtractionResult, Node } from '../src/types';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const constraints = (r: ExtractionResult): Node[] => r.nodes.filter((n) => n.kind === 'constraint');
const find = (r: ExtractionResult, origin: string, name: string): Node => {
  const hit = constraints(r).find((n) => n.constraint!.origin === origin && n.name === name);
  if (!hit) throw new Error(`no ${origin} constraint on ${name}: ${constraints(r).map((n) => `${n.constraint!.origin}:${n.name}`).join(', ')}`);
  return hit;
};
const edgesOf = (r: ExtractionResult, kind: Edge['kind']): Edge[] => r.edges.filter((e) => e.kind === kind);
const nameOf = (r: ExtractionResult, id: string): string => r.nodes.find((n) => n.id === id)?.name ?? '?';

const FORM = `import { z } from 'zod';

type AccountRole = 'member' | 'admin' | 'owner';

export const InvoiceSchema = z.object({
  invoiceCode: z
    .string()
    .min(4)
    .max(64)
    .regex(/^[A-Z0-9-]+$/),
  quantity: z.number().min(1).max(99),
  kind: z.enum(['credit', 'debit']),
});

const CODE_MAX = 64;

export function submitInvoice(form: { invoiceCode: string; quantity: number }) {
  if (
    form.invoiceCode.length < 4 ||
    form.invoiceCode.length > CODE_MAX
  ) {
    throw new ValidationError('Invalid invoiceCode length');
  }
  if (!/^[A-Z]+$/.test(form.invoiceCode)) return false;
  if (form.quantity < 1) {
    return Response.json({ error: 'bad' }, { status: 400 });
  }
  if (form.invoiceCode.length > 1000) {
    console.log('long');
  }
  return InvoiceSchema.safeParse(form);
}

export function SignupForm() {
  return <input name="invoiceCode" minLength={4} maxLength={64} pattern="[A-Z]+" required />;
}
`;

describe('TypeScript / React constraints', () => {
  let r: ExtractionResult;
  beforeAll(() => {
    r = extractFromSource('src/SignupForm.tsx', FORM);
  });

  it('reads a multi-line if guard as the bounds of the valid region, with its way out', () => {
    const guard = find(r, 'if-guard', 'invoiceCode');
    const lengthRule = constraints(r).find((n) => n.constraint!.origin === 'if-guard' && n.constraint!.ruleKind === 'length')!;
    expect(lengthRule.constraint).toMatchObject({ tier: 'value', normalizedTarget: 'invoice_code', normalized: { minLength: 4, maxLength: 64 } });
    expect(lengthRule.constraint!.deviationAction).toContain("throw new ValidationError('Invalid invoiceCode length')");
    expect(lengthRule.startLine).toBe(18);
    expect(guard.constraint!.origin).toBe('if-guard');
    const deviates = edgesOf(r, 'deviates_to').find((e) => e.source === lengthRule.id)!;
    expect(nameOf(r, deviates.target)).toBe('submitInvoice');
    expect(deviates.line).toBe(22);
    expect(deviates.metadata).toMatchObject({ action: expect.stringContaining('throw') });
  });

  it('reads a negated regex test, a 4xx response, and ignores an if that is not a way out', () => {
    const pattern = constraints(r).find((n) => n.constraint!.origin === 'if-guard' && n.constraint!.ruleKind === 'pattern')!;
    expect(pattern.constraint!.normalized).toEqual({ pattern: '^[A-Z]+$' });
    expect(pattern.constraint!.deviationAction).toBe('return false');
    const quantity = constraints(r).find((n) => n.constraint!.origin === 'if-guard' && n.name === 'quantity')!;
    expect(quantity.constraint!.normalized).toEqual({ min: 1 });
    expect(quantity.constraint!.deviationAction).toBe('return HTTP 400');
    expect(constraints(r).some((n) => n.constraint!.normalized.maxLength === 1000)).toBe(false);
  });

  it('reads a Zod chain split over lines, with the schema as owner', () => {
    const code = find(r, 'zod', 'invoiceCode');
    expect(code.constraint).toMatchObject({ tier: 'type', ruleKind: 'length', owner: 'InvoiceSchema', normalized: { minLength: 4, maxLength: 64, pattern: '^[A-Z0-9-]+$' } });
    expect(find(r, 'zod', 'quantity').constraint!.normalized).toEqual({ min: 1, max: 99 });
    expect(find(r, 'zod', 'kind').constraint!.normalized).toEqual({ enumValues: ['credit', 'debit'] });
  });

  it('reads a string-literal union and JSX input attributes', () => {
    expect(find(r, 'union-type', 'AccountRole').constraint!.normalized.enumValues).toEqual(['member', 'admin', 'owner']);
    expect(find(r, 'union-type', 'AccountRole').constraint!.normalizedTarget).toBe('account_role');
    const input = find(r, 'jsx-attr', 'invoiceCode');
    expect(input.constraint).toMatchObject({ tier: 'value', normalized: { minLength: 4, maxLength: 64, pattern: '[A-Z]+', required: true, nullable: false } });
  });

  it('binds a schema to the function that parses with it', () => {
    const validates = edgesOf(r, 'validates');
    expect(validates.map((e) => `${nameOf(r, e.source)}->${nameOf(r, e.target)}`)).toEqual(['InvoiceSchema->submitInvoice']);
  });

  it('ids every constraint constraint:<hash>, keeps every edge inside the file, and ties rules to their holders', () => {
    for (const n of constraints(r)) expect(n.id).toMatch(/^constraint:[0-9a-f]{32}$/);
    const ids = new Set(r.nodes.map((n) => n.id));
    for (const e of r.edges) {
      expect(ids.has(e.source)).toBe(true);
      expect(ids.has(e.target)).toBe(true);
    }
    expect(edgesOf(r, 'constrains').length).toBe(constraints(r).length);
  });

  it('is deterministic', () => {
    const again = extractFromSource('src/SignupForm.tsx', FORM);
    expect(again.nodes.map((n) => n.id)).toEqual(r.nodes.map((n) => n.id));
    expect(again.edges).toEqual(r.edges);
  });

  it('leaves a file that states no rule exactly as the ordinary extractor made it', () => {
    const plain = 'export function add(a: number, b: number) { return a + b; }\n';
    expect(mayHoldConstraints('typescript', plain)).toBe(false);
    const bundle = `if(l.length>5){throw new Error("x")}${'var a=1;'.repeat(100)}`;
    expect(mayHoldConstraints('javascript', bundle)).toBe(false);
    expect(constraints(extractFromSource('src/add.ts', plain))).toEqual([]);
    const loops = 'for (let i = 0; i < list.length; i++) { if (list[i] > 3) break; }\n';
    expect(constraints(extractFromSource('src/loop.ts', loops))).toEqual([]);
  });
});

describe('Yup', () => {
  const source = `import { yup } from '@/lib/yup';

export const useValidate = () => {
  const schema = yup
    .object({
      abbreviation: yup
        .string()
        .required(t('common:validate-required_text'))
        .max(20, t('common:validate-max', { max: 20 })),
      nameJa: yup.string().trim().required().max(100),
      description: yup.string().max(MAX_DESCRIPTION),
      rank: yup.number().min(1).max(9),
      kind: yup.string().oneOf(['a', 'b', null]),
      note: yup.string().nullable(),
    })
    .required();
  return { schema };
};

const MAX_DESCRIPTION = 200;
`;
  let r: ExtractionResult;
  beforeAll(() => {
    r = extractFromSource('src/components/domain/segment/CreateForm/hooks/useValidate/useValidate.ts', source);
  });

  it('reads a chain as a rule on the field, with a string max as a length and a number max as a bound', () => {
    expect(find(r, 'yup', 'abbreviation').constraint).toMatchObject({ tier: 'type', ruleKind: 'length', normalized: { maxLength: 20, minLength: 1, required: true, nullable: false } });
    expect(find(r, 'yup', 'nameJa').constraint!.normalized).toMatchObject({ maxLength: 100, minLength: 1 });
    expect(find(r, 'yup', 'description').constraint!.normalized).toEqual({ maxLength: 200 });
    expect(find(r, 'yup', 'rank').constraint!.normalized).toEqual({ min: 1, max: 9 });
    expect(find(r, 'yup', 'kind').constraint!.normalized).toEqual({ allowedValues: ['a', 'b'] });
  });

  it('names the owner by the folder when the variable says nothing', () => {
    expect(find(r, 'yup', 'abbreviation').constraint!.owner).toBe('segment');
  });

  it('leaves a field that only says nullable', () => {
    expect(constraints(r).some((n) => n.constraint!.origin === 'yup' && n.name === 'note')).toBe(false);
  });
});

describe('Yup methods, tests and conditions', () => {
  const definition = `import * as yup from 'yup';

yup.addMethod<yup.StringSchema>(yup.string, 'alphanumericWithSymbols', function (message: string) {
  return this.matches(/^[0-9a-zA-Z()*\\-:;_+&<>]+$/, message);
});
`;
  const usage = `export const schema = yup.object({
  code: yup.string().required().alphanumericWithSymbols('bad').max(20),
  accountId: yup.string().test('duplicated-account-id', 'dup', (v, ctx) => true),
  rate: yup.number().when('isTaxEffectTarget', ([flag], schema) => (flag ? schema.required() : schema)),
  plain: yup.string().trim(),
});
`;
  let d: ExtractionResult;
  let u: ExtractionResult;
  beforeAll(() => {
    d = extractFromSource('src/lib/yup/validators/alphanumeric.ts', definition);
    u = extractFromSource('src/useSchema.ts', usage);
  });

  it('reads a method the project adds to yup as a rule with no field, carrying its pattern', () => {
    expect(find(d, 'yup-method', 'alphanumericWithSymbols').constraint).toMatchObject({ normalizedTarget: '*', ruleKind: 'pattern', normalized: { pattern: '^[0-9a-zA-Z()*\\-:;_+&<>]+$' } });
  });

  it('names the custom method, the test and the condition a field has', () => {
    expect(find(u, 'yup', 'code').constraint).toMatchObject({ customMethods: ['alphanumericWithSymbols'], normalized: { maxLength: 20 } });
    expect(find(u, 'yup', 'accountId').constraint).toMatchObject({ ruleKind: 'custom_guard', customChecks: ['test:duplicated-account-id'] });
    expect(find(u, 'yup', 'rate').constraint!.customChecks).toEqual(['when:isTaxEffectTarget']);
    expect(constraints(u).some((n) => n.name === 'plain')).toBe(false);
  });
});

describe('react-hook-form and MUI inputs', () => {
  const source = `export function Form({ register }) {
  return (
    <>
      <Controller
        name="nameJa"
        rules={{ required: 'required', maxLength: { value: 100, message: 'too long' } }}
        render={({ field }) => <TextField {...field} slotProps={{ htmlInput: { maxLength: 100 } }} />}
      />
      <Controller name="description" render={() => <TextField inputProps={{ maxLength: 200 }} />} />
      <input {...register('abbreviation', { maxLength: 20, required: true })} />
    </>
  );
}
`;
  let r: ExtractionResult;
  beforeAll(() => {
    r = extractFromSource('src/Form.tsx', source);
  });

  it('reads Controller rules, MUI input props named by the enclosing Controller, and register options', () => {
    expect(find(r, 'jsx-props', 'nameJa').constraint!.normalized).toMatchObject({ maxLength: 100 });
    expect(find(r, 'jsx-props', 'description').constraint!.normalized).toEqual({ maxLength: 200 });
    expect(find(r, 'react-hook-form', 'abbreviation').constraint!.normalized).toEqual({ maxLength: 20, required: true, nullable: false });
  });
});
