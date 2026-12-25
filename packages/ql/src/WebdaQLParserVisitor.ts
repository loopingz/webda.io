// Generated from src/WebdaQLParser.g4 by ANTLR 4.9.0-SNAPSHOT


import { ParseTreeVisitor } from "antlr4ts/tree/ParseTreeVisitor.js";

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
 * This interface defines a complete generic visitor for a parse tree produced
 * by `WebdaQLParser`.
 *
 * @param <Result> The return type of the visit operation. Use `void` for
 * operations with no return type.
 */
export interface WebdaQLParserVisitor<Result> extends ParseTreeVisitor<Result> {
	/**
	 * Visit a parse tree produced by the `booleanAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitBooleanAtom?: (ctx: BooleanAtomContext) => Result;

	/**
	 * Visit a parse tree produced by the `integerAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitIntegerAtom?: (ctx: IntegerAtomContext) => Result;

	/**
	 * Visit a parse tree produced by the `numberAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitNumberAtom?: (ctx: NumberAtomContext) => Result;

	/**
	 * Visit a parse tree produced by the `stringAtom`
	 * labeled alternative in `WebdaQLParser.values`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitStringAtom?: (ctx: StringAtomContext) => Result;

	/**
	 * Visit a parse tree produced by the `likeExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitLikeExpression?: (ctx: LikeExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `inExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitInExpression?: (ctx: InExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `containsExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitContainsExpression?: (ctx: ContainsExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `isNullExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitIsNullExpression?: (ctx: IsNullExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `isNotNullExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitIsNotNullExpression?: (ctx: IsNotNullExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `binaryComparisonExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitBinaryComparisonExpression?: (ctx: BinaryComparisonExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `andLogicExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitAndLogicExpression?: (ctx: AndLogicExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `orLogicExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitOrLogicExpression?: (ctx: OrLogicExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `subExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitSubExpression?: (ctx: SubExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `atomExpression`
	 * labeled alternative in `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitAtomExpression?: (ctx: AtomExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `fieldItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitFieldItem?: (ctx: FieldItemContext) => Result;

	/**
	 * Visit a parse tree produced by the `countAllItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitCountAllItem?: (ctx: CountAllItemContext) => Result;

	/**
	 * Visit a parse tree produced by the `countDistinctItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitCountDistinctItem?: (ctx: CountDistinctItemContext) => Result;

	/**
	 * Visit a parse tree produced by the `metricItem`
	 * labeled alternative in `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitMetricItem?: (ctx: MetricItemContext) => Result;

	/**
	 * Visit a parse tree produced by the `nowFunction`
	 * labeled alternative in `WebdaQLParser.functionCall`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitNowFunction?: (ctx: NowFunctionContext) => Result;

	/**
	 * Visit a parse tree produced by the `valuesAtom`
	 * labeled alternative in `WebdaQLParser.atom`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitValuesAtom?: (ctx: ValuesAtomContext) => Result;

	/**
	 * Visit a parse tree produced by the `identifierAtom`
	 * labeled alternative in `WebdaQLParser.atom`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitIdentifierAtom?: (ctx: IdentifierAtomContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.webdaql`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitWebdaql?: (ctx: WebdaqlContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.statement`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitStatement?: (ctx: StatementContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.deleteStatement`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitDeleteStatement?: (ctx: DeleteStatementContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.updateStatement`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitUpdateStatement?: (ctx: UpdateStatementContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.selectStatement`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitSelectStatement?: (ctx: SelectStatementContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.filterQuery`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitFilterQuery?: (ctx: FilterQueryContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.whereClause`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitWhereClause?: (ctx: WhereClauseContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.assignmentList`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitAssignmentList?: (ctx: AssignmentListContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.assignment`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitAssignment?: (ctx: AssignmentContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.fieldList`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitFieldList?: (ctx: FieldListContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.selectItem`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitSelectItem?: (ctx: SelectItemContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.groupByExpression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitGroupByExpression?: (ctx: GroupByExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.limitExpression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitLimitExpression?: (ctx: LimitExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.offsetExpression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitOffsetExpression?: (ctx: OffsetExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.orderFieldExpression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitOrderFieldExpression?: (ctx: OrderFieldExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.orderExpression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitOrderExpression?: (ctx: OrderExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.expression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitExpression?: (ctx: ExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by the `values`
	 * labeled alternative in `WebdaQLParser.selectItemselectItemselectItemselectItemexpressionexpressionexpressionexpressionexpressionexpressionexpressionexpressionexpressionexpressionvaluesvaluesvaluesvaluesatomatomfunctionCall`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitValues?: (ctx: ValuesContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.atom`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitAtom?: (ctx: AtomContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.identifier`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitIdentifier?: (ctx: IdentifierContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.booleanLiteral`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitBooleanLiteral?: (ctx: BooleanLiteralContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.stringLiteral`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitStringLiteral?: (ctx: StringLiteralContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.integerLiteral`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitIntegerLiteral?: (ctx: IntegerLiteralContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.numberLiteral`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitNumberLiteral?: (ctx: NumberLiteralContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.parameter`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitParameter?: (ctx: ParameterContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.setExpression`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitSetExpression?: (ctx: SetExpressionContext) => Result;

	/**
	 * Visit a parse tree produced by `WebdaQLParser.functionCall`.
	 * @param ctx the parse tree
	 * @return the visitor result
	 */
	visitFunctionCall?: (ctx: FunctionCallContext) => Result;
}

