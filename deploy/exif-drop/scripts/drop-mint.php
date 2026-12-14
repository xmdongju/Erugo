<?php

declare(strict_types=1);

require '/var/www/html/vendor/autoload.php';

$app = require '/var/www/html/bootstrap/app.php';
$kernel = $app->make(Illuminate\Contracts\Console\Kernel::class);
$kernel->bootstrap();

use App\Models\ReverseShareInvite;
use App\Models\Setting;
use App\Models\Share;
use App\Models\User;
use App\Support\ReverseShareInviteToken;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Str;

$rawSlug = $argv[1] ?? 'drop';
$slug = preg_replace('/[^a-z0-9_-]/', '', strtolower((string) $rawSlug));
if ($slug === '' || strlen($slug) < 2 || strlen($slug) > 32) {
    $slug = 'drop';
}

$rawLabel = trim((string) ($argv[2] ?? $slug));
$label = $rawLabel !== '' ? mb_substr($rawLabel, 0, 48) : $slug;
$channelEmail = "drop-{$slug}@local.invalid";
$recipientName = "{$label} (永久原图通道 /{$slug})";

$owner = User::where('admin', true)->orderBy('id')->first();
if (!$owner) {
    $owner = User::where(function ($query) {
        $query->where('is_guest', false)->orWhereNull('is_guest');
    })->orderBy('id')->first();
}

if (!$owner) {
    echo json_encode(['status' => 'setup_needed'], JSON_UNESCAPED_UNICODE) . PHP_EOL;
    exit(0);
}

$allowSetting = Setting::where('key', 'allow_reverse_shares')->first();
if ($allowSetting && !filter_var($allowSetting->value, FILTER_VALIDATE_BOOLEAN)) {
    echo json_encode(['status' => 'disabled'], JSON_UNESCAPED_UNICODE) . PHP_EOL;
    exit(0);
}

// Garbage-collect expired uncompleted permanent-channel invites & orphaned guest users
$expiredInvites = ReverseShareInvite::where(function ($q) {
        $q->where('recipient_email', 'like', 'drop-%@local.invalid');
    })
    ->whereNull('completed_at')
    ->where('expires_at', '<', now())
    ->get();

foreach ($expiredInvites as $old) {
    if (Share::where('invite_id', $old->id)->exists()) {
        continue;
    }
    $guestId = $old->guest_user_id;
    $old->delete();
    if ($guestId) {
        User::where('id', $guestId)->where('is_guest', true)->delete();
    }
}

// Keep at most 25 pending uncompleted invites per channel so bots cannot bloat SQLite
$pendingIds = ReverseShareInvite::where('recipient_email', $channelEmail)
    ->whereNull('completed_at')
    ->orderByDesc('id')
    ->pluck('id')
    ->all();

if (count($pendingIds) > 25) {
    $excessIds = array_slice($pendingIds, 25);
    $excessInvites = ReverseShareInvite::whereIn('id', $excessIds)->get();
    foreach ($excessInvites as $old) {
        if (Share::where('invite_id', $old->id)->exists()) {
            continue;
        }
        $guestId = $old->guest_user_id;
        $old->delete();
        if ($guestId) {
            User::where('id', $guestId)->where('is_guest', true)->delete();
        }
    }
}

$expiresAt = now()->addHours(2);

$guestUser = User::createAccount([
    'name' => $label,
    'email' => 'guest_' . Str::lower(Str::random(20)) . '@drop.invalid',
    'password' => Hash::make(Str::random(32)),
], [
    'is_guest' => true,
]);

$encryptedToken = ReverseShareInviteToken::issue($guestUser, $expiresAt);

$invite = ReverseShareInvite::create([
    'user_id' => $owner->id,
    'guest_user_id' => $guestUser->id,
    'recipient_name' => $recipientName,
    'recipient_email' => $channelEmail,
    'message' => "永久原图上传通道 (/{$slug})",
    'expires_at' => $expiresAt,
]);

echo json_encode([
    'status' => 'ok',
    'slug' => $slug,
    'invite_id' => $invite->id,
    'token' => $encryptedToken,
], JSON_UNESCAPED_UNICODE) . PHP_EOL;
