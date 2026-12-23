import type { Translation } from './en';

const ja: Translation = {
    common: {
        dialogLabel: 'インテグレーションを接続',
        close: '閉じる',
        loading: '読み込み中',
        back: '戻る',
        finish: '完了',
        tryAgain: '再試行',
        connecting: '接続中...',
        connect: '接続',
        viewGuide: '接続ガイドを見る',
        needHelp: 'お困りですか？',
        securedBy: '提供元',
        step: 'ステップ {current} / {total}'
    },
    integrationsList: {
        title: 'インテグレーションを選択',
        description: '以下のリストから API インテグレーションを選択してください。',
        noIntegrations: 'インテグレーションが見つかりません。',
        noIntegrationsDescription: 'この環境ではインテグレーションが設定されていません。Tenklo ダッシュボードで最初のインテグレーションを追加してください。',
        connectTo: '{provider} に接続',
        searchPlaceholder: 'インテグレーションを検索',
        noResults: '「{query}」に一致するインテグレーションはありません。',
        error: '設定の読み込み中にエラーが発生しました'
    },
    go: {
        linkAccount: '{provider} アカウントを連携',
        fieldDocumentation: '{field} のドキュメントを見る',
        showSecret: '{field} を表示',
        hideSecret: '{field} を非表示',
        connect: '接続',
        success: '成功しました！',
        successMessage: '{provider} インテグレーションの設定が完了しました。',
        connectionFailed: '接続に失敗しました',
        connectionErrorGeneric: '認証中にエラーが発生しました。サポートチームまでお問い合わせください。',
        showErrorDetails: 'エラーの詳細を表示',
        hideErrorDetails: 'エラーの詳細を非表示',
        tryAgain: 'もう一度お試しください',
        backToList: 'インテグレーション一覧に戻る',
        willConnect: '{provider} に接続します。',
        popupWarning: 'ポップアップが開きます。ブラウザがポップアップをブロックしないようにしてください。',
        popupBlocked: '認証ポップアップがブラウザによってブロックされました。ポップアップを許可してください。',
        popupClosed: '認証ポップアップが処理の完了前に閉じられました。もう一度お試しください。',
        closeTab: 'このタブを閉じても問題ありません。',
        authorizationFailed: '認証に失敗しました。',
        invalidCredentials: '{provider} が認証情報を検証できませんでした。入力内容を確認して、もう一度お試しください。',
        resourceCapped: '許可されている接続数の上限に達しました。管理者にお問い合わせください。',
        invalidPreconfigured: '管理者が事前設定したフィールドが無効です。サポートまでお問い合わせください。'
    },
    metaSignup: {
        title: 'WhatsApp Business の番号を接続',
        step1: 'ビジネスを管理している Facebook アカウントでログインします。',
        step2: 'ビジネス、WhatsApp Business アカウント、電話番号を選択または作成します。',
        step3: 'Meta から届くコードで番号を確認し、確定します。',
        button: 'Facebook で続行',
        connecting: '番号を接続しています...',
        loading: 'Meta の登録を読み込んでいます...',
        cancelled: '登録が完了前に閉じられました。もう一度お試しください。',
        failed: '番号を接続できませんでした。もう一度お試しください。',
        notConfigured: 'この連携は WhatsApp 登録用にまだ設定されていません。サポートにお問い合わせください。'
    },
    whatsapp: {
        title: 'WhatsAppでQRコードをスキャン',
        step1: 'スマートフォンでWhatsAppを開きます。',
        step2: '設定 → リンク済みデバイス → デバイスをリンク に進みます。',
        step3: 'スマートフォンをこの画面に向けてコードをスキャンします。',
        generating: 'QRコードを生成しています...',
        linking: '番号をリンクしています...',
        refreshes: 'コードは自動的に更新されます。',
        qrTimeout: 'QRコードが時間内にスキャンされませんでした。もう一度お試しください。',
        banned: 'WhatsAppはこの番号をブロックしました。',
        failed: '番号をリンクできませんでした。もう一度お試しください。',
        unavailable: '現在WhatsAppを利用できません。しばらくしてからもう一度お試しください。'
    }
};

export default ja;
