import { shortHash } from './screens'
import { Icon } from './Icon'

/** In-wallet status only: no OS notification, no service worker. */
export const TxStatusToast = ({
	txHash,
	confirmed,
}: {
	txHash: string
	confirmed: boolean
}) => (
	<div
		className={`tx-toast ${confirmed ? 'is-confirmed' : ''}`}
		role="status"
		aria-live="polite"
	>
		<span className="tx-toast-mark">
			<Icon
				name={confirmed ? 'check' : 'refresh'}
				size={18}
				className={confirmed ? undefined : 'tx-toast-spinner'}
			/>
		</span>
		<span className="tx-toast-text">
			<strong>
				{confirmed ? 'Transaction confirmed' : 'Sent, awaiting confirmation'}
			</strong>
			<small className="mono">{shortHash(txHash)}</small>
		</span>
	</div>
)
