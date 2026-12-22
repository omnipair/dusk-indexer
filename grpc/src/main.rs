use clap::Parser;

mod preview_origins;
mod db_listener;
mod dusk_payloads;
mod dusk_stream;
mod grpc_server;
mod logging;

use grpc_server::stream::SwapsUpdate;

#[derive(Parser, Debug)]
#[command(name = "omnipair-grpc-server")]
#[command(about = "Standalone gRPC streaming server for Omnipair swap updates")]
struct Args {
    /// Port for the gRPC server
    #[arg(long, env = "GRPC_PORT", default_value = "50051")]
    grpc_port: u16,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Initialize environment and logging
    dotenv::dotenv().ok();
    logging::init();

    let args = Args::parse();

    log::info!("Starting Omnipair gRPC Streaming Server");
    log::info!("gRPC port: {}", args.grpc_port);

    // Initialize database connection
    let database_url =
        std::env::var("DATABASE_URL").expect("DATABASE_URL environment variable must be set");

    // Ten sessions by default; DUSK_DB_POOL_MAX lowers it, e.g. for a second
    // fleet that shares this PostgreSQL server.
    let max_connections = match std::env::var("DUSK_DB_POOL_MAX") {
        Ok(raw) if !raw.is_empty() => match raw.parse::<u32>() {
            // Two sessions belong to the listeners (swaps, and the Dusk stream
            // when DUSK_API_URL is set) for the life of the process.
            Ok(value) if (4..=50).contains(&value) => value,
            _ => return Err("DUSK_DB_POOL_MAX must be an integer from 4 to 50".into()),
        },
        _ => 10,
    };
    log::info!("Connecting to PostgreSQL (pool of {max_connections})...");
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(max_connections)
        .connect(&database_url)
        .await?;

    // Test the connection
    sqlx::query("SELECT 1").fetch_one(&pool).await?;
    log::info!("Database connection established successfully");

    // Create broadcast channel for swap updates
    let (broadcast_tx, _broadcast_rx) = tokio::sync::broadcast::channel::<SwapsUpdate>(100);

    // Start DB listener task
    let listener_tx = broadcast_tx.clone();
    let listener_pool = pool.clone();
    tokio::spawn(async move {
        log::info!("Starting PostgreSQL LISTEN/NOTIFY listener task");
        if let Err(e) = db_listener::start_db_listener(&listener_pool, listener_tx).await {
            log::error!("DB listener task failed: {}", e);
        }
    });

    // Explicit native configuration; never infer a Dusk deployment from legacy
    // data.
    let native = std::env::var("DUSK_API_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(|url| dusk_stream::DuskStream::start(pool.clone(), &url))
        .transpose()?;

    // Start gRPC server (blocking)
    log::info!("Starting gRPC server on port {}", args.grpc_port);
    grpc_server::start_grpc_server(broadcast_tx, native, args.grpc_port).await?;

    Ok(())
}
