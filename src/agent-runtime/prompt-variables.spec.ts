import { fillVariables, PromptVariableError } from './prompt-variables';

describe('fillVariables inherited names', () => {
  it.each(['__proto__', 'constructor', 'toString'])(
    'treats {{%s}} as a variable without a value',
    (name) => {
      expect(() => fillVariables(`{{${name}}}`, {})).toThrow(
        PromptVariableError,
      );
    },
  );
});

describe('fillVariables', () => {
  it('wraps each value in a state tag', () => {
    expect(
      fillVariables('Hi {{name}}, {{ topic_2 }}!', {
        name: 'Ann',
        topic_2: 'tax',
      }),
    ).toBe(
      'Hi <state name="name">Ann</state>, <state name="topic_2">tax</state>!',
    );
  });

  it('writes strings as they are and other types as JSON', () => {
    const out = fillVariables('{{a}}|{{b}}|{{c}}|{{d}}|{{e}}', {
      a: 'text',
      b: 5,
      c: true,
      d: { x: [1, 'y'] },
      e: null,
    });
    expect(out).toBe(
      '<state name="a">text</state>|<state name="b">5</state>|<state name="c">true</state>|<state name="d">{"x":[1,"y"]}</state>|<state name="e">null</state>',
    );
  });

  it.each(['<state', '</state', '<STATE', '</State', '<StAtE name="x">'])(
    'escapes %s inside a value, in any letter case',
    (fragment) => {
      const out = fillVariables('{{v}}', { v: `before ${fragment} after` });
      const inner = out.slice('<state name="v">'.length, -'</state>'.length);
      expect(inner).not.toMatch(/<\/?state/i);
      expect(inner).toContain('&lt;');
      expect(out.startsWith('<state name="v">')).toBe(true);
      expect(out.endsWith('</state>')).toBe(true);
    },
  );

  it('does not expand braces found inside a value', () => {
    expect(fillVariables('{{a}}', { a: '{{b}}', b: 'SECRET' })).toBe(
      '<state name="a">{{b}}</state>',
    );
  });

  it('fills a variable used twice twice, and leaves other text alone', () => {
    expect(fillVariables('x {{a}} y {{a}} {single} {{ }}', { a: '1' })).toBe(
      'x <state name="a">1</state> y <state name="a">1</state> {single} {{ }}',
    );
  });

  it('keeps unicode values intact', () => {
    expect(fillVariables('{{a}}', { a: 'héllo 🌍' })).toBe(
      '<state name="a">héllo 🌍</state>',
    );
  });

  it.each([[{}], [{ a: undefined }]])(
    'fails naming the missing variable only (%j)',
    (state) => {
      const error = (() => {
        try {
          fillVariables('{{a}} {{b}}', { ...state, b: 'PRIVATE-VALUE' });
        } catch (e) {
          return e as PromptVariableError;
        }
      })();
      expect(error).toBeInstanceOf(PromptVariableError);
      expect(error!.variable).toBe('a');
      expect(error!.message).toContain('a');
      expect(error!.message).not.toContain('PRIVATE-VALUE');
    },
  );
});
