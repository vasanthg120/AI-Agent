"""HubSpot OAuth refresh in python-agent (sync path) — mirrors the Node side in
IntegrationsService.refreshOAuthToken: the organization's OWN HubSpot app is used,
the refresh token is kept (HubSpot does not rotate it), and a failed refresh marks
the connection needs_reauth so sync stops retrying a dead connection."""

from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

from app.integrations import oauth_refresh


def _doc(expires_in_seconds: int, **extra):
    return {
        "_id": "row-1",
        "provider": "hubspot",
        "organizationId": "org-1",
        "authType": "oauth2",
        "credentialsEncrypted": "ENC-CREDS",
        "refreshTokenEncrypted": "ENC-REFRESH",
        "oauthClientId": "own-client-id",
        "oauthClientSecretEncrypted": "ENC-SECRET",
        "oauthMeta": {"hubId": "4242"},
        "tokenExpiresAt": datetime.now(timezone.utc) + timedelta(seconds=expires_in_seconds),
        **extra,
    }


def _db(doc):
    db = MagicMock()
    db.integration_credentials.find_one.return_value = doc
    return db


def test_hubspot_refresher_uses_form_encoded_refresh_grant_and_keeps_meta():
    response = MagicMock()
    response.json.return_value = {"access_token": "new-access", "expires_in": 1800}
    with patch.object(oauth_refresh.requests, "post", return_value=response) as post:
        result = oauth_refresh._refresh_hubspot("rt", {"hubId": "4242"}, "cid", "csecret")
    url = post.call_args.args[0]
    assert url == "https://api.hubapi.com/oauth/v1/token"
    assert post.call_args.kwargs["data"] == {
        "grant_type": "refresh_token",
        "refresh_token": "rt",
        "client_id": "cid",
        "client_secret": "csecret",
    }
    assert result == {"accessToken": "new-access", "expiresIn": 1800, "oauthMeta": {"hubId": "4242"}}


def test_hubspot_refresher_raises_when_no_access_token_returned():
    response = MagicMock()
    response.json.return_value = {"message": "refresh token is invalid"}
    with patch.object(oauth_refresh.requests, "post", return_value=response):
        try:
            oauth_refresh._refresh_hubspot("rt", {}, "cid", "csecret")
        except RuntimeError as exc:
            assert "invalid" in str(exc)
        else:
            raise AssertionError("expected RuntimeError")


def test_valid_token_is_returned_without_calling_hubspot():
    db = _db(_doc(1800))
    with patch.object(oauth_refresh, "get_db", return_value=db), patch.object(
        oauth_refresh, "decrypt", return_value='{"accessToken": "still-good"}'
    ), patch.object(oauth_refresh.requests, "post") as post:
        result = oauth_refresh.get_valid_oauth_credentials("hubspot", "org-1")
    assert result["accessToken"] == "still-good"
    post.assert_not_called()


def test_expired_token_refreshes_with_the_organizations_own_app_and_stores_it_encrypted():
    db = _db(_doc(-10))
    refresher = MagicMock(return_value={"accessToken": "fresh", "expiresIn": 1800, "oauthMeta": {"hubId": "4242"}})
    with patch.object(oauth_refresh, "get_db", return_value=db), patch.object(
        oauth_refresh, "decrypt", return_value="own-client-secret"
    ), patch.object(oauth_refresh, "decrypt_token", return_value="plain-refresh"), patch.object(
        oauth_refresh, "encrypt", side_effect=lambda value: f"ENC({value})"
    ), patch.dict(oauth_refresh._REFRESHERS, {"hubspot": refresher}):
        result = oauth_refresh.get_valid_oauth_credentials("hubspot", "org-1")

    refresher.assert_called_once_with("plain-refresh", {"hubId": "4242"}, "own-client-id", "own-client-secret")
    assert result["accessToken"] == "fresh"
    update = db.integration_credentials.update_one.call_args.args[1]["$set"]
    assert update["credentialsEncrypted"] == 'ENC({"accessToken": "fresh"})'
    assert "refreshTokenEncrypted" not in update  # HubSpot does not rotate refresh tokens


def test_failed_refresh_marks_needs_reauth_and_returns_none():
    db = _db(_doc(-10))
    refresher = MagicMock(side_effect=RuntimeError("invalid_grant"))
    with patch.object(oauth_refresh, "get_db", return_value=db), patch.object(
        oauth_refresh, "decrypt", return_value="own-client-secret"
    ), patch.object(oauth_refresh, "decrypt_token", return_value="plain-refresh"), patch.dict(
        oauth_refresh._REFRESHERS, {"hubspot": refresher}
    ):
        assert oauth_refresh.get_valid_oauth_credentials("hubspot", "org-1") is None
    db.integration_credentials.update_one.assert_called_once_with({"_id": "row-1"}, {"$set": {"status": "needs_reauth"}})


def test_needs_reauth_connection_is_not_retried():
    db = _db(_doc(-10, status="needs_reauth"))
    with patch.object(oauth_refresh, "get_db", return_value=db), patch.object(oauth_refresh.requests, "post") as post:
        assert oauth_refresh.get_valid_oauth_credentials("hubspot", "org-1") is None
    post.assert_not_called()
