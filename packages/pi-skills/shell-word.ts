export type Word = {
  readonly text: string;
  readonly literal: boolean;
  readonly bare?: boolean | undefined;
  readonly variable?: string | undefined;
};

export type Piece = Word & { readonly plain: boolean };
