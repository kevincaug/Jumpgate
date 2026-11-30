mod commands;
mod data_dir;
mod error;
mod hops;
mod logging;
mod prompts;
mod settings;
mod state;

use tauri::Manager;
use tracing_subscriber::EnvFilter;

use commands::{doc, export, import, rdp, sftp, ssh, update, vault};

pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info,russh=warn")))
        .try_init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::UpdateState::default())
        .setup(|app| {
            // JUMPGATE_DATA_DIR allows a portable / test data folder.
            let data_dir = match std::env::var_os("JUMPGATE_DATA_DIR") {
                Some(d) => d.into(),
                None => data_dir::adopt_old(app.path().app_data_dir()?),
            };
            std::fs::create_dir_all(&data_dir)?;
            tracing::info!("data folder: {}", data_dir.display());
            app.manage(state::AppState::load(app.handle().clone(), data_dir)?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            doc::app_info,
            doc::doc_load,
            doc::doc_save,
            doc::settings_get,
            doc::settings_set,
            doc::system_monospace_fonts,
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_change_password,
            vault::secret_status,
            vault::secret_update,
            vault::prompt_respond,
            ssh::ssh_open,
            ssh::ssh_input,
            ssh::ssh_resize,
            ssh::session_close,
            ssh::tunnel_list,
            ssh::tunnel_set,
            ssh::session_log_start,
            ssh::session_log_stop,
            ssh::read_text_file,
            ssh::ssh_agent_keys,
            export::export_summary,
            export::export_write,
            import::import_preview,
            import::import_apply,
            import::default_ssh_config,
            rdp::rdp_open,
            rdp::rdp_input,
            sftp::sftp_home,
            sftp::sftp_list,
            sftp::sftp_mkdir,
            sftp::sftp_rename,
            sftp::sftp_remove,
            sftp::sftp_download,
            sftp::sftp_upload,
            sftp::sftp_cancel,
            sftp::local_path_exists,
            update::update_check,
            update::update_download,
            update::update_install,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Jumpgate");
}
