//! Public cached leaderboards endpoints.
use crate::{
    app::{Lane, Route, cached},
    context::Ctx,
    http_boundary::{Reply, TaskRequest},
    leaderboards::{public_leaderboards_board, public_leaderboards_overview},
    util::Res,
};

pub const ROUTES: &[Route] = &[
    cached("/api/v1/leaderboards", Lane::Read, overview),
    cached("/api/v1/leaderboards/:board/:window", Lane::Read, board_window),
];

fn overview(ctx: &Ctx, _: &TaskRequest) -> Res<Reply> {
    Ok(Reply::json(200, &public_leaderboards_overview(ctx)?))
}

fn board_window(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    Ok(Reply::json(200, &public_leaderboards_board(ctx, c.param("board"), c.param("window"))?))
}
