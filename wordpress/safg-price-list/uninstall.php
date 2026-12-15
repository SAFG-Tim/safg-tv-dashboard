<?php
// Removes the plugin's settings and saved prices when it is deleted in WordPress.
if (!defined('WP_UNINSTALL_PLUGIN')) {
	exit;
}
delete_option('safg_pl_settings');
global $wpdb;
$wpdb->query("DELETE FROM {$wpdb->options} WHERE option_name LIKE 'safg\\_pl\\_store\\_%' OR option_name LIKE '\\_transient\\_safg\\_pl\\_fresh\\_%' OR option_name LIKE '\\_transient\\_timeout\\_safg\\_pl\\_fresh\\_%'");
