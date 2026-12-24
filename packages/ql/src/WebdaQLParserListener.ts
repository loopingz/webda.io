// Generated from src/WebdaQLParser.g4 by ANTLR 4.9.0-SNAPSHOT


import { ParseTreeListener } from "antlr4ts/tree/ParseTreeListener.js";

import { BooleanAtomContext } from "./WebdaQLParser.js";
import { IntegerAtomContext } from "./WebdaQLParser.js";
import { NumberAtomContext } from "./WebdaQLParser.js";
import { StringAtomContext } from "./WebdaQLParser.js";
import { LikeExpressionContext } from "./WebdaQLParser.js";
import { InExpressionContext } from "./WebdaQLParser.js";
import { ContainsExpressionContext } from "./WebdaQLParser.js";
import { IsNullExpressionContext } from "./WebdaQLParser.js";
import { IsNotNullExpressionContext } from "./WebdaQLParser.js";
import { BinaryComparisonExpressionContext } from "./WebdaQLParser.js";
import { AndLogicExpressionContext } from "./WebdaQLParser.js";
import { OrLogicExpressionContext } from "./WebdaQLParser.js";
import { SubExpressionContext } from "./WebdaQLParser.js";
import { AtomExpressionContext } from "./WebdaQLParser.js";
import { FieldItemContext } from "./WebdaQLParser.js";
import { CountAllItemContext } from "./WebdaQLParser.js";
import { CountDistinctItemContext } from "./WebdaQLParser.js";
import { MetricItemContext } from "./WebdaQLParser.js";
import { NowFunctionContext } from "./WebdaQLParser.js";
import { ValuesAtomContext } from "./WebdaQLParser.js";
import { IdentifierAtomContext } from "./WebdaQLParser.js";
import { WebdaqlContext } from "./WebdaQLParser.js";
import { StatementContext } from "./WebdaQLParser.js";
import { DeleteStatementContext } from "./WebdaQLParser.js";
import { UpdateStatementContext } from "./WebdaQLParser.js";
import { SelectStatementContext } from "./WebdaQLParser.js";
import { FilterQueryContext } from "./WebdaQLParser.js";
import { WhereClauseContext } from "./WebdaQLParser.js";
import { AssignmentListContext } from "./WebdaQLParser.js";
import { AssignmentContext } from "./WebdaQLParser.js";
import { FieldListContext } from "./WebdaQLParser.js";
import { SelectItemContext } from "./WebdaQLParser.js";
import { GroupByExpressionContext } from "./WebdaQLParser.js";
import { LimitExpressionContext } from "./WebdaQLParser.js";
import { OffsetExpressionContext } from "./WebdaQLParser.js";
import { OrderFieldExpressionContext } from "./WebdaQLParser.js";
import { OrderExpressionContext } from "./WebdaQLParser.js";
import { ExpressionContext } from "./WebdaQLParser.js";
import { ValuesContext } from "./WebdaQLParser.js";
import { AtomContext } from "./WebdaQLParser.js";
import { IdentifierContext } from "./WebdaQLParser.js";
import { BooleanLiteralContext } from "./WebdaQLParser.js";
import { StringLiteralContext } from "./WebdaQLParser.js";
import { IntegerLiteralContext } from "./WebdaQLParser.js";
import { NumberLiteralContext } from "./WebdaQLParser.js";
import { ParameterContext } from "./WebdaQLParser.js";
import { SetExpressionContext } from "./WebdaQLParser.js";
import { FunctionCallContext } from "./WebdaQLParser.js";


/**
 * This interface defines a complete listener for a parse tree produced by
 * `WebdaQLParser`.
 */
export interface WebdaQLParserListener extends ParseTreeListener {
	/**
	 * Enter a parse tree produced by the `booleanAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 */
	enterBooleanAtom?: (ctx: BooleanAtomContext) => void;
	/**
	 * Exit a parse tree produced by the `booleanAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 */
	exitBooleanAtom?: (ctx: BooleanAtomContext) => void;

	/**
	 * Enter a parse tree produced by the `integerAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 */
	enterIntegerAtom?: (ctx: IntegerAtomContext) => void;
	/**
	 * Exit a parse tree produced by the `integerAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 */
	exitIntegerAtom?: (ctx: IntegerAtomContext) => void;

	/**
	 * Enter a parse tree produced by the `numberAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 */
	enterNumberAtom?: (ctx: NumberAtomContext) => void;
	/**
	 * Exit a parse tree produced by the `numberAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 */
	exitNumberAtom?: (ctx: NumberAtomContext) => void;

	/**
	 * Enter a parse tree produced by the `stringAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 */
	enterStringAtom?: (ctx: StringAtomContext) => void;
	/**
	 * Exit a parse tree produced by the `stringAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 */
	exitStringAtom?: (ctx: StringAtomContext) => void;

	/**
	 * Enter a parse tree produced by the `likeExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterLikeExpression?: (ctx: LikeExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `likeExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitLikeExpression?: (ctx: LikeExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `inExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterInExpression?: (ctx: InExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `inExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitInExpression?: (ctx: InExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `containsExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterContainsExpression?: (ctx: ContainsExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `containsExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitContainsExpression?: (ctx: ContainsExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `isNullExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterIsNullExpression?: (ctx: IsNullExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `isNullExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitIsNullExpression?: (ctx: IsNullExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `isNotNullExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterIsNotNullExpression?: (ctx: IsNotNullExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `isNotNullExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitIsNotNullExpression?: (ctx: IsNotNullExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `binaryComparisonExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterBinaryComparisonExpression?: (ctx: BinaryComparisonExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `binaryComparisonExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitBinaryComparisonExpression?: (ctx: BinaryComparisonExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `andLogicExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterAndLogicExpression?: (ctx: AndLogicExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `andLogicExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitAndLogicExpression?: (ctx: AndLogicExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `orLogicExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterOrLogicExpression?: (ctx: OrLogicExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `orLogicExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitOrLogicExpression?: (ctx: OrLogicExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `subExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterSubExpression?: (ctx: SubExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `subExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitSubExpression?: (ctx: SubExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `atomExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterAtomExpression?: (ctx: AtomExpressionContext) => void;
	/**
	 * Exit a parse tree produced by the `atomExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitAtomExpression?: (ctx: AtomExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `fieldItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	enterFieldItem?: (ctx: FieldItemContext) => void;
	/**
	 * Exit a parse tree produced by the `fieldItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	exitFieldItem?: (ctx: FieldItemContext) => void;

	/**
	 * Enter a parse tree produced by the `countAllItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	enterCountAllItem?: (ctx: CountAllItemContext) => void;
	/**
	 * Exit a parse tree produced by the `countAllItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	exitCountAllItem?: (ctx: CountAllItemContext) => void;

	/**
	 * Enter a parse tree produced by the `countDistinctItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	enterCountDistinctItem?: (ctx: CountDistinctItemContext) => void;
	/**
	 * Exit a parse tree produced by the `countDistinctItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	exitCountDistinctItem?: (ctx: CountDistinctItemContext) => void;

	/**
	 * Enter a parse tree produced by the `metricItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	enterMetricItem?: (ctx: MetricItemContext) => void;
	/**
	 * Exit a parse tree produced by the `metricItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	exitMetricItem?: (ctx: MetricItemContext) => void;

	/**
	 * Enter a parse tree produced by the `nowFunction`
	 * labeled alternative in `WebdaQLParser.functionCall`.
	 * @param ctx the parse tree
	 */
	enterNowFunction?: (ctx: NowFunctionContext) => void;
	/**
	 * Exit a parse tree produced by the `nowFunction`
	 * labeled alternative in `WebdaQLParser.functionCall`.
	 * @param ctx the parse tree
	 */
	exitNowFunction?: (ctx: NowFunctionContext) => void;

	/**
	 * Enter a parse tree produced by the `valuesAtom`
	 * labeled alternative in `WebdaQLParser.atom`.
	 * @param ctx the parse tree
	 */
	enterValuesAtom?: (ctx: ValuesAtomContext) => void;
	/**
	 * Exit a parse tree produced by the `valuesAtom`
	 * labeled alternative in `WebdaQLParser.atom`.
	 * @param ctx the parse tree
	 */
	exitValuesAtom?: (ctx: ValuesAtomContext) => void;

	/**
	 * Enter a parse tree produced by the `identifierAtom`
	 * labeled alternative in `WebdaQLParser.atom`.
	 * @param ctx the parse tree
	 */
	enterIdentifierAtom?: (ctx: IdentifierAtomContext) => void;
	/**
	 * Exit a parse tree produced by the `identifierAtom`
	 * labeled alternative in `WebdaQLParser.atom`.
	 * @param ctx the parse tree
	 */
	exitIdentifierAtom?: (ctx: IdentifierAtomContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.webdaql`.
	 * @param ctx the parse tree
	 */
	enterWebdaql?: (ctx: WebdaqlContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.webdaql`.
	 * @param ctx the parse tree
	 */
	exitWebdaql?: (ctx: WebdaqlContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.statement`.
	 * @param ctx the parse tree
	 */
	enterStatement?: (ctx: StatementContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.statement`.
	 * @param ctx the parse tree
	 */
	exitStatement?: (ctx: StatementContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.deleteStatement`.
	 * @param ctx the parse tree
	 */
	enterDeleteStatement?: (ctx: DeleteStatementContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.deleteStatement`.
	 * @param ctx the parse tree
	 */
	exitDeleteStatement?: (ctx: DeleteStatementContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.updateStatement`.
	 * @param ctx the parse tree
	 */
	enterUpdateStatement?: (ctx: UpdateStatementContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.updateStatement`.
	 * @param ctx the parse tree
	 */
	exitUpdateStatement?: (ctx: UpdateStatementContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.selectStatement`.
	 * @param ctx the parse tree
	 */
	enterSelectStatement?: (ctx: SelectStatementContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.selectStatement`.
	 * @param ctx the parse tree
	 */
	exitSelectStatement?: (ctx: SelectStatementContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.filterQuery`.
	 * @param ctx the parse tree
	 */
	enterFilterQuery?: (ctx: FilterQueryContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.filterQuery`.
	 * @param ctx the parse tree
	 */
	exitFilterQuery?: (ctx: FilterQueryContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.whereClause`.
	 * @param ctx the parse tree
	 */
	enterWhereClause?: (ctx: WhereClauseContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.whereClause`.
	 * @param ctx the parse tree
	 */
	exitWhereClause?: (ctx: WhereClauseContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.assignmentList`.
	 * @param ctx the parse tree
	 */
	enterAssignmentList?: (ctx: AssignmentListContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.assignmentList`.
	 * @param ctx the parse tree
	 */
	exitAssignmentList?: (ctx: AssignmentListContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.assignment`.
	 * @param ctx the parse tree
	 */
	enterAssignment?: (ctx: AssignmentContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.assignment`.
	 * @param ctx the parse tree
	 */
	exitAssignment?: (ctx: AssignmentContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.fieldList`.
	 * @param ctx the parse tree
	 */
	enterFieldList?: (ctx: FieldListContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.fieldList`.
	 * @param ctx the parse tree
	 */
	exitFieldList?: (ctx: FieldListContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	enterSelectItem?: (ctx: SelectItemContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 */
	exitSelectItem?: (ctx: SelectItemContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.groupByExpression`.
	 * @param ctx the parse tree
	 */
	enterGroupByExpression?: (ctx: GroupByExpressionContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.groupByExpression`.
	 * @param ctx the parse tree
	 */
	exitGroupByExpression?: (ctx: GroupByExpressionContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.limitExpression`.
	 * @param ctx the parse tree
	 */
	enterLimitExpression?: (ctx: LimitExpressionContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.limitExpression`.
	 * @param ctx the parse tree
	 */
	exitLimitExpression?: (ctx: LimitExpressionContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.offsetExpression`.
	 * @param ctx the parse tree
	 */
	enterOffsetExpression?: (ctx: OffsetExpressionContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.offsetExpression`.
	 * @param ctx the parse tree
	 */
	exitOffsetExpression?: (ctx: OffsetExpressionContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.orderFieldExpression`.
	 * @param ctx the parse tree
	 */
	enterOrderFieldExpression?: (ctx: OrderFieldExpressionContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.orderFieldExpression`.
	 * @param ctx the parse tree
	 */
	exitOrderFieldExpression?: (ctx: OrderFieldExpressionContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.orderExpression`.
	 * @param ctx the parse tree
	 */
	enterOrderExpression?: (ctx: OrderExpressionContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.orderExpression`.
	 * @param ctx the parse tree
	 */
	exitOrderExpression?: (ctx: OrderExpressionContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	enterExpression?: (ctx: ExpressionContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 */
	exitExpression?: (ctx: ExpressionContext) => void;

	/**
	 * Enter a parse tree produced by the `values`
	 * labeled alternative in `WebdaQLParser.selectItemselectItemselectItemselectItemexpressionexpressionexpressionexpressionexpressionexpressionexpressionexpressionexpressionexpressionvaluesvaluesvaluesvaluesatomatomfunctionCall`.
	 * @param ctx the parse tree
	 */
	enterValues?: (ctx: ValuesContext) => void;
	/**
	 * Exit a parse tree produced by the `values`
	 * labeled alternative in `WebdaQLParser.selectItemselectItemselectItemselectItemexpressionexpressionexpressionexpressionexpressionexpressionexpressionexpressionexpressionexpressionvaluesvaluesvaluesvaluesatomatomfunctionCall`.
	 * @param ctx the parse tree
	 */
	exitValues?: (ctx: ValuesContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.atom`.
	 * @param ctx the parse tree
	 */
	enterAtom?: (ctx: AtomContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.atom`.
	 * @param ctx the parse tree
	 */
	exitAtom?: (ctx: AtomContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.identifier`.
	 * @param ctx the parse tree
	 */
	enterIdentifier?: (ctx: IdentifierContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.identifier`.
	 * @param ctx the parse tree
	 */
	exitIdentifier?: (ctx: IdentifierContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.booleanLiteral`.
	 * @param ctx the parse tree
	 */
	enterBooleanLiteral?: (ctx: BooleanLiteralContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.booleanLiteral`.
	 * @param ctx the parse tree
	 */
	exitBooleanLiteral?: (ctx: BooleanLiteralContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.stringLiteral`.
	 * @param ctx the parse tree
	 */
	enterStringLiteral?: (ctx: StringLiteralContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.stringLiteral`.
	 * @param ctx the parse tree
	 */
	exitStringLiteral?: (ctx: StringLiteralContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.integerLiteral`.
	 * @param ctx the parse tree
	 */
	enterIntegerLiteral?: (ctx: IntegerLiteralContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.integerLiteral`.
	 * @param ctx the parse tree
	 */
	exitIntegerLiteral?: (ctx: IntegerLiteralContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.numberLiteral`.
	 * @param ctx the parse tree
	 */
	enterNumberLiteral?: (ctx: NumberLiteralContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.numberLiteral`.
	 * @param ctx the parse tree
	 */
	exitNumberLiteral?: (ctx: NumberLiteralContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.parameter`.
	 * @param ctx the parse tree
	 */
	enterParameter?: (ctx: ParameterContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.parameter`.
	 * @param ctx the parse tree
	 */
	exitParameter?: (ctx: ParameterContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.setExpression`.
	 * @param ctx the parse tree
	 */
	enterSetExpression?: (ctx: SetExpressionContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.setExpression`.
	 * @param ctx the parse tree
	 */
	exitSetExpression?: (ctx: SetExpressionContext) => void;

	/**
	 * Enter a parse tree produced by `WebdaQLParser.functionCall`.
	 * @param ctx the parse tree
	 */
	enterFunctionCall?: (ctx: FunctionCallContext) => void;
	/**
	 * Exit a parse tree produced by `WebdaQLParser.functionCall`.
	 * @param ctx the parse tree
	 */
	exitFunctionCall?: (ctx: FunctionCallContext) => void;
}

