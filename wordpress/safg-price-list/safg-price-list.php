<?php
/**
 * Plugin Name: SAFG Price List
 * Description: Shows live SAFG prices from NetSuite on any page with the [safg_price_list] and [safg_price] shortcodes.
 * Version:     1.0.0
 * Author:      SAFG
 * License:     Proprietary
 *
 * How it works: the shortcodes ask SAFG's price feed for the items listed by NetSuite internal ID,
 * keep the answer for a few minutes, and render a plain HTML table. If the feed can't be reached,
 * the page keeps showing the last prices it got. Only the public Base price is ever shown.
 */

if (!defined('ABSPATH')) {
	exit;
}

const SAFG_PL_OPTION   = 'safg_pl_settings';
const SAFG_PL_STORE    = 'safg_pl_store_';   // + level: last good prices, id => item
const SAFG_PL_FRESH    = 'safg_pl_fresh_';   // + md5: transient that marks a set of IDs as fresh
const SAFG_PL_MAX      = 300;                // the feed takes at most 300 IDs per request
const SAFG_PL_DEFAULT_URL = 'https://safg-tv-dashboard-dplys.ondigitalocean.app/api/prices';

/* ------------------------------------------------------------------ settings */

function safg_pl_settings() {
	$s = get_option(SAFG_PL_OPTION, array());
	return array(
		'feed_url'      => !empty($s['feed_url']) ? $s['feed_url'] : SAFG_PL_DEFAULT_URL,
		'feed_key'      => isset($s['feed_key']) ? $s['feed_key'] : '',
		'cache_minutes' => isset($s['cache_minutes']) ? max(1, (int) $s['cache_minutes']) : 15,
	);
}

add_action('admin_menu', function () {
	add_options_page('SAFG Price List', 'SAFG Price List', 'manage_options', 'safg-price-list', 'safg_pl_settings_page');
});

add_action('admin_init', function () {
	register_setting('safg_pl', SAFG_PL_OPTION, array('sanitize_callback' => 'safg_pl_sanitize'));
});

function safg_pl_sanitize($in) {
	$old = safg_pl_settings();
	$out = array();
	$out['feed_url'] = esc_url_raw(trim(isset($in['feed_url']) ? $in['feed_url'] : ''));
	if ($out['feed_url'] === '') {
		$out['feed_url'] = SAFG_PL_DEFAULT_URL;
	}
	// A blank key field means "keep the saved key", so the key never has to be shown again.
	$key = isset($in['feed_key']) ? trim($in['feed_key']) : '';
	$out['feed_key'] = $key !== '' ? $key : $old['feed_key'];
	$out['cache_minutes'] = max(1, min(240, (int) (isset($in['cache_minutes']) ? $in['cache_minutes'] : 15)));
	return $out;
}

function safg_pl_settings_page() {
	if (!current_user_can('manage_options')) {
		return;
	}
	$s = safg_pl_settings();
	echo '<div class="wrap"><h1>SAFG Price List</h1>';
	echo '<form method="post" action="options.php">';
	settings_fields('safg_pl');
	echo '<table class="form-table">';
	echo '<tr><th><label for="safg_pl_url">Feed URL</label></th><td><input id="safg_pl_url" class="regular-text" type="url" name="' . esc_attr(SAFG_PL_OPTION) . '[feed_url]" value="' . esc_attr($s['feed_url']) . '"></td></tr>';
	echo '<tr><th><label for="safg_pl_key">Feed key</label></th><td><input id="safg_pl_key" class="regular-text" type="password" autocomplete="new-password" name="' . esc_attr(SAFG_PL_OPTION) . '[feed_key]" value="" placeholder="' . ($s['feed_key'] ? 'Saved. Leave blank to keep it.' : 'Paste the key from Tim') . '"></td></tr>';
	echo '<tr><th><label for="safg_pl_min">Refresh prices every</label></th><td><input id="safg_pl_min" type="number" min="1" max="240" name="' . esc_attr(SAFG_PL_OPTION) . '[cache_minutes]" value="' . esc_attr($s['cache_minutes']) . '"> minutes</td></tr>';
	echo '</table>';
	submit_button();
	echo '</form>';

	// Check the feed with a few IDs, skipping the cache.
	$ids_raw = isset($_GET['safg_pl_ids']) ? sanitize_text_field(wp_unslash($_GET['safg_pl_ids'])) : '5691,5641,5859';
	echo '<h2>Check the feed</h2><form method="get"><input type="hidden" name="page" value="safg-price-list">';
	wp_nonce_field('safg_pl_check', 'safg_pl_nonce');
	echo '<input class="regular-text" name="safg_pl_ids" value="' . esc_attr($ids_raw) . '"> ';
	submit_button('Check', 'secondary', 'safg_pl_check', false);
	echo '<p class="description">NetSuite internal IDs, separated by commas.</p></form>';
	if (isset($_GET['safg_pl_check']) && isset($_GET['safg_pl_nonce']) && wp_verify_nonce(sanitize_text_field(wp_unslash($_GET['safg_pl_nonce'])), 'safg_pl_check')) {
		$r = safg_pl_fetch(safg_pl_parse_ids($ids_raw), 'base');
		if (is_wp_error($r)) {
			echo '<div class="notice notice-error inline"><p>' . esc_html($r->get_error_message()) . '</p></div>';
		} else {
			echo '<div class="notice notice-success inline"><p>Feed OK' . (!empty($r['demo']) ? ' (sample data: live prices are not connected yet)' : '') . '. Prices as of ' . esc_html($r['as_of']) . '.';
			if (!empty($r['missing'])) {
				echo ' Not found or inactive: ' . esc_html(implode(', ', $r['missing'])) . '.';
			}
			echo '</p></div>';
			echo safg_pl_table($r['items'], '', '', true);
		}
	}
	echo '</div>';
}

/* ------------------------------------------------------------------ data */

function safg_pl_parse_ids($s) {
	$ids = array();
	foreach (preg_split('/[\s,]+/', (string) $s) as $t) {
		if (preg_match('/^\d{1,9}$/', $t)) {
			$n = (int) $t;
			if (!in_array($n, $ids, true)) {
				$ids[] = $n;
			}
		}
	}
	return $ids;
}

function safg_pl_level($level) {
	$level = strtolower(trim((string) $level));
	return $level === '' ? 'base' : preg_replace('/[^a-z0-9_]/', '', $level);
}

/** One call to the feed (in chunks of 300). Returns array or WP_Error. */
function safg_pl_fetch($ids, $level) {
	$s = safg_pl_settings();
	if ($s['feed_key'] === '') {
		return new WP_Error('safg_pl', 'No feed key saved yet (Settings > SAFG Price List).');
	}
	$out = array('items' => array(), 'missing' => array(), 'as_of' => '', 'demo' => false);
	foreach (array_chunk($ids, SAFG_PL_MAX) as $chunk) {
		$url = add_query_arg(array('items' => implode(',', $chunk), 'level' => $level), $s['feed_url']);
		$res = wp_remote_get($url, array('timeout' => 8, 'headers' => array('X-Price-Key' => $s['feed_key'], 'Accept' => 'application/json')));
		if (is_wp_error($res)) {
			return new WP_Error('safg_pl', 'Could not reach the price feed: ' . $res->get_error_message());
		}
		$code = (int) wp_remote_retrieve_response_code($res);
		$body = json_decode(wp_remote_retrieve_body($res), true);
		if ($code !== 200 || !is_array($body) || !isset($body['items'])) {
			$msg = is_array($body) && isset($body['error']) ? $body['error'] : 'unexpected answer';
			return new WP_Error('safg_pl', 'Price feed said ' . $code . ': ' . $msg);
		}
		$out['items']   = array_merge($out['items'], $body['items']);
		$out['missing'] = array_merge($out['missing'], isset($body['missing']) ? $body['missing'] : array());
		$out['as_of']   = isset($body['as_of']) ? $body['as_of'] : '';
		$out['demo']    = !empty($body['demo']);
	}
	return $out;
}

/**
 * Prices for these IDs, in the order given. Uses the cache while fresh, refreshes it when not,
 * and falls back to the last good prices if the feed is down.
 */
function safg_pl_get($ids, $level) {
	$level = safg_pl_level($level);
	if (!$ids) {
		return array('items' => array(), 'as_of' => '');
	}
	$store_key = SAFG_PL_STORE . $level;
	$store = get_option($store_key, array('items' => array(), 'as_of' => ''));
	$sorted = $ids;
	sort($sorted);
	$fresh_key = SAFG_PL_FRESH . md5($level . '|' . implode(',', $sorted));

	if (!get_transient($fresh_key)) {
		$s = safg_pl_settings();
		$r = safg_pl_fetch($ids, $level);
		if (is_wp_error($r)) {
			// Keep showing the last good prices; try again in 2 minutes.
			set_transient($fresh_key, 1, 2 * MINUTE_IN_SECONDS);
			if (function_exists('error_log')) {
				error_log('[safg-price-list] ' . $r->get_error_message());
			}
		} else {
			foreach ($r['items'] as $it) {
				$store['items'][(int) $it['id']] = $it;
			}
			foreach ($r['missing'] as $gone) {
				unset($store['items'][(int) $gone]); // inactive or deleted items drop off
			}
			$store['as_of'] = $r['as_of'];
			$store['demo']  = $r['demo'];
			update_option($store_key, $store, false);
			set_transient($fresh_key, 1, $s['cache_minutes'] * MINUTE_IN_SECONDS);
		}
	}

	$items = array();
	foreach ($ids as $id) {
		if (isset($store['items'][$id])) {
			$items[] = $store['items'][$id];
		}
	}
	return array('items' => $items, 'as_of' => $store['as_of'], 'missing' => array_values(array_diff($ids, array_map(function ($i) { return (int) $i['id']; }, $items))));
}

/** Collect every ID used on the current page, so [safg_price] rows cost one feed call, not one each. */
function safg_pl_page_ids($level) {
	static $seen = array();
	if (isset($seen[$level])) {
		return $seen[$level];
	}
	$ids = array();
	$post = get_post();
	if ($post && !empty($post->post_content)) {
		if (preg_match_all('/\[safg_price(?:_list)?\b([^\]]*)\]/', $post->post_content, $m)) {
			foreach ($m[1] as $attr_text) {
				$a = shortcode_parse_atts($attr_text);
				$a = is_array($a) ? $a : array();
				if (safg_pl_level(isset($a['level']) ? $a['level'] : 'base') !== $level) {
					continue;
				}
				$raw = isset($a['items']) ? $a['items'] : (isset($a['id']) ? $a['id'] : '');
				foreach (safg_pl_parse_ids($raw) as $id) {
					if (!in_array($id, $ids, true)) {
						$ids[] = $id;
					}
				}
			}
		}
	}
	return $seen[$level] = $ids;
}

/* ------------------------------------------------------------------ output */

function safg_pl_money($p) {
	return '$' . number_format((float) $p, 2);
}

function safg_pl_date($iso) {
	$t = $iso ? strtotime($iso) : false;
	return $t ? wp_date('M j, Y', $t) : '';
}

function safg_pl_css() {
	static $done = false;
	if ($done) {
		return '';
	}
	$done = true;
	return '<style>
.safg-pl{margin:0 0 1.5em;font-size:15px}
.safg-pl__bar{background:#2e7d32;color:#fff;font-weight:700;text-transform:uppercase;letter-spacing:.04em;padding:.45em .8em}
.safg-pl table{width:100%;border-collapse:collapse;margin:0}
.safg-pl th{text-align:left;font-size:.8em;text-transform:uppercase;color:#555;border-bottom:2px solid #2e7d32;padding:.4em .8em}
.safg-pl td{padding:.45em .8em;border:0}
.safg-pl tbody tr:nth-child(even){background:#f1f7f1}
.safg-pl .safg-pl__unit{white-space:nowrap;color:#444}
.safg-pl .safg-pl__price{text-align:right;font-weight:700;white-space:nowrap}
.safg-pl th.safg-pl__price{font-weight:700}
.safg-pl__asof{font-size:.8em;color:#666;margin-top:.4em}
</style>';
}

function safg_pl_table($items, $title, $as_of, $show_unit) {
	$h = safg_pl_css() . '<div class="safg-pl">';
	if ($title !== '') {
		$h .= '<div class="safg-pl__bar">' . esc_html($title) . '</div>';
	}
	$h .= '<table><thead><tr><th>Item</th>' . ($show_unit ? '<th class="safg-pl__unit">Unit</th>' : '') . '<th class="safg-pl__price">Price</th></tr></thead><tbody>';
	foreach ($items as $it) {
		$h .= '<tr><td>' . esc_html($it['name']) . '</td>';
		if ($show_unit) {
			$h .= '<td class="safg-pl__unit">' . esc_html($it['unit']) . '</td>';
		}
		$h .= '<td class="safg-pl__price">' . esc_html(safg_pl_money($it['price'])) . '</td></tr>';
	}
	$h .= '</tbody></table>';
	if ($as_of !== '') {
		$h .= '<div class="safg-pl__asof">Prices as of ' . esc_html(safg_pl_date($as_of)) . '. Subject to change.</div>';
	}
	return $h . '</div>';
}

function safg_pl_admin_note($text) {
	return current_user_can('edit_posts') ? '<!-- SAFG price list: ' . esc_html($text) . ' -->' : '';
}

/**
 * [safg_price_list title="Asian Greens" items="5691,5641,5859" level="base" unit="yes" date="yes"]
 * One table (one section). Items show in the order listed. Unknown or inactive IDs are left out.
 */
add_shortcode('safg_price_list', function ($atts) {
	$a = shortcode_atts(array('title' => '', 'items' => '', 'level' => 'base', 'unit' => 'yes', 'date' => 'yes'), $atts, 'safg_price_list');
	$ids = safg_pl_parse_ids($a['items']);
	if (!$ids) {
		return safg_pl_admin_note('no item IDs given');
	}
	$level = safg_pl_level($a['level']);
	$page_ids = safg_pl_page_ids($level);
	$want = array_values(array_unique(array_merge($page_ids, $ids)));
	$r = safg_pl_get($want, $level);
	$byId = array();
	foreach ($r['items'] as $it) {
		$byId[(int) $it['id']] = $it;
	}
	$items = array();
	$missing = array();
	foreach ($ids as $id) {
		if (isset($byId[$id])) {
			$items[] = $byId[$id];
		} else {
			$missing[] = $id;
		}
	}
	$note = $missing ? safg_pl_admin_note('not found or inactive: ' . implode(', ', $missing)) : '';
	if (!$items) {
		return $note;
	}
	return safg_pl_table($items, (string) $a['title'], $a['date'] === 'no' ? '' : $r['as_of'], $a['unit'] !== 'no') . $note;
});

/**
 * [safg_price id="5691"]                -> $5.50
 * [safg_price id="5691" show="unit"]    -> $5.50 / LB
 * [safg_price id="5691" show="name"]    -> Cilantro - LB
 * For rows Joe lays out himself. All [safg_price] tags on a page share one feed call.
 */
add_shortcode('safg_price', function ($atts) {
	$a = shortcode_atts(array('id' => '', 'level' => 'base', 'show' => 'price'), $atts, 'safg_price');
	$ids = safg_pl_parse_ids($a['id']);
	if (!$ids) {
		return safg_pl_admin_note('no item ID given');
	}
	$id = $ids[0];
	$level = safg_pl_level($a['level']);
	$want = array_values(array_unique(array_merge(safg_pl_page_ids($level), array($id))));
	$r = safg_pl_get($want, $level);
	foreach ($r['items'] as $it) {
		if ((int) $it['id'] === $id) {
			if ($a['show'] === 'name') {
				return esc_html($it['name']);
			}
			if ($a['show'] === 'unit') {
				return esc_html(safg_pl_money($it['price']) . ' / ' . ($it['unit_abbr'] !== '' ? $it['unit_abbr'] : $it['unit']));
			}
			return esc_html(safg_pl_money($it['price']));
		}
	}
	return safg_pl_admin_note('not found or inactive: ' . $id);
});
